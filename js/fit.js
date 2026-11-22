/*
 * fit.js — calibration (inverse modelling) of the transport parameters.
 *
 * Finds the porosity θ and the dispersivity α = D/v that make the modelled
 * layer values agree best with measured profiles (least squares), within
 * bounds taken from the literature. MODEL.md §12.
 *
 * Why θ and α: with time counted in applied water (t = n·W/(v·θ), MODEL.md §6)
 * a profile after n applications depends on θ and α only; v cancels. v and
 * D = α·v then follow from the infiltration time of one application.
 *
 * Method: coarse grid over the bounds, then Levenberg–Marquardt (the model is
 * linearised at each step and a damped linear least-squares problem is
 * solved). Parameters are θ and ln α, kept inside the bounds.
 *
 * Pure and DOM-free. UMD: window.AgroFit / module.exports.
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory(require('./solver.js'), require('./model.js'));
  } else {
    root.AgroFit = factory(root.AgroSolver, root.AgroModel);
  }
})(typeof self !== 'undefined' ? self : this, function (Solver, Model) {
  'use strict';

  /**
   * Default search bounds. α: Perfect et al. (2002) report 1–192 mm and
   * Vanderborght et al. (2000) 1.7–16.1 cm, so 0.1–20 cm. θ: water-filled
   * porosity under ponding, 0.2–0.6. PROJECT_LOG §1c F7.
   */
  var BOUNDS = { theta: [0.2, 0.6], alpha: [0.1, 20] };

  var GRID = 21;          // grid points per parameter
  var MAX_ITER = 60;      // Levenberg–Marquardt iterations
  var BOUND_TOL = 1e-3;   // relative distance that counts as "on the bound"

  function isNum(v) {
    return typeof v === 'number' && isFinite(v);
  }

  function clamp(v, lo, hi) {
    return v < lo ? lo : v > hi ? hi : v;
  }

  // ---------------------------------------------------------------------------
  // Observations and the forward model
  // ---------------------------------------------------------------------------

  /**
   * Measured values that can be compared with the model: profiles whose id
   * names an observation time of the scenario (app<n>, extra<k>), not the
   * initial profile (it is the model input), at sampling depths of the scenario.
   * `ids` limits the profiles; default all.
   */
  function observations(s, ids) {
    var geometry = Model.sampleGeometry(s.samples, s.sampleMode);
    var timeIds = Model.observationTimes(s).map(function (tm) { return tm.id; });
    var out = [];
    (s.measured || []).forEach(function (m) {
      if (m.id === 'initial' || timeIds.indexOf(m.id) < 0) return;
      if (ids && ids.indexOf(m.id) < 0) return;
      (m.values || []).forEach(function (v) {
        var g = geometry.filter(function (gg) { return gg.depth === v.depth; })[0];
        if (g && isNum(v.c)) out.push({ id: m.id, label: m.label || m.id, depth: v.depth, g: g, measured: v.c });
      });
    });
    return out;
  }

  /**
   * Forward model for a fixed scenario and observation list:
   * predict(theta, alpha) → modelled value for every observation.
   * v is the scenario's value; it cancels for profiles after applications and
   * sets the clock only for extra times given in hours.
   */
  function predictor(s, obs) {
    var u = s.transport.u;
    var jumps = Model.initialJumps(s.samples, s.sampleMode);
    return function (theta, alpha) {
      var sc = { transport: { u: u, D: alpha * u, theta: theta }, schedule: s.schedule, extraTimes: s.extraTimes };
      var tById = {};
      Model.observationTimes(sc).forEach(function (tm) { tById[tm.id] = tm.t; });
      var engine = Solver.createEngine({ u: u, D: alpha * u, cIn: s.cIn, jumps: jumps });
      return obs.map(function (o) {
        var g = o.g;
        var t = tById[o.id];
        return g.bottom > g.top ? engine.average(g.top, g.bottom, t) : engine.concentration(g.depth, t);
      });
    };
  }

  function sse(model, obs) {
    var sum = 0;
    for (var i = 0; i < obs.length; i++) {
      var d = model[i] - obs[i].measured;
      sum += d * d;
    }
    return sum;
  }

  // ---------------------------------------------------------------------------
  // Small linear algebra (2 × 2) and statistics
  // ---------------------------------------------------------------------------

  function solve2(a, b) {
    var det = a[0][0] * a[1][1] - a[0][1] * a[1][0];
    if (!(Math.abs(det) > 0)) return null;
    return [(b[0] * a[1][1] - a[0][1] * b[1]) / det, (a[0][0] * b[1] - b[0] * a[1][0]) / det];
  }

  function inverse2(a) {
    var det = a[0][0] * a[1][1] - a[0][1] * a[1][0];
    if (!(Math.abs(det) > 0)) return null;
    return [[a[1][1] / det, -a[0][1] / det], [-a[1][0] / det, a[0][0] / det]];
  }

  /**
   * Two-sided 95 % Student t quantile for ν degrees of freedom
   * (Cornish–Fisher expansion around z = 1.959964; error < 0.5 % for ν ≥ 3).
   */
  function t95(nu) {
    var z = 1.959964;
    var z3 = z * z * z;
    var z5 = z3 * z * z;
    var z7 = z5 * z * z;
    return z + (z3 + z) / (4 * nu) + (5 * z5 + 16 * z3 + 3 * z) / (96 * nu * nu) +
      (3 * z7 + 19 * z5 + 17 * z3 - 15 * z) / (384 * nu * nu * nu);
  }

  function stats(pairs) {
    var n = pairs.length;
    var mMean = 0;
    var cMean = 0;
    pairs.forEach(function (p) { mMean += p.measured / n; cMean += p.model / n; });
    var sumSq = 0;
    var ssTot = 0;
    var sxy = 0;
    var sxx = 0;
    var syy = 0;
    pairs.forEach(function (p) {
      var d = p.model - p.measured;
      sumSq += d * d;
      ssTot += (p.measured - mMean) * (p.measured - mMean);
      sxy += (p.model - cMean) * (p.measured - mMean);
      sxx += (p.model - cMean) * (p.model - cMean);
      syy += (p.measured - mMean) * (p.measured - mMean);
    });
    return {
      n: n,
      rmse: Math.sqrt(sumSq / n),
      bias: cMean - mMean,
      nse: ssTot > 0 ? 1 - sumSq / ssTot : null,
      r2: sxx > 0 && syy > 0 ? (sxy * sxy) / (sxx * syy) : null
    };
  }

  // ---------------------------------------------------------------------------
  // Calibration
  // ---------------------------------------------------------------------------

  /**
   * Check calibration options. Returns a list of messages; empty when valid.
   */
  function validate(s, opts) {
    var errors = [];
    var b = (opts && opts.bounds) || BOUNDS;
    if (!(isNum(b.theta[0]) && isNum(b.theta[1]) && b.theta[0] > 0 && b.theta[0] < b.theta[1] && b.theta[1] <= 1)) {
      errors.push('Porosity bounds must satisfy 0 < lower < upper ≤ 1.');
    }
    if (!(isNum(b.alpha[0]) && isNum(b.alpha[1]) && b.alpha[0] > 0 && b.alpha[0] < b.alpha[1])) {
      errors.push('Dispersivity bounds must satisfy 0 < lower < upper.');
    }
    Model.validate(s).forEach(function (e) { errors.push(e.message); });
    if (!errors.length && observations(s, opts && opts.ids).length < 3) {
      errors.push('Calibration needs at least 3 measured values after leaching started.');
    }
    return errors;
  }

  /**
   * Calibrate θ and α on the scenario's measured profiles.
   * @param {Object} s     scenario with `measured`
   * @param {Object} [opts] { ids: profile ids to use, bounds: { theta: [lo, hi], alpha: [lo, hi] } }
   * @returns {Object} see README "Calibration"
   */
  function calibrate(s, opts) {
    opts = opts || {};
    var errors = validate(s, opts);
    if (errors.length) throw new Error(errors[0]);
    var bounds = opts.bounds || BOUNDS;
    var obs = observations(s, opts.ids);
    var predict = predictor(s, obs);
    var evaluations = 0;

    // Parameter vector p = [θ, ln α], kept inside the bounds.
    var lo = [bounds.theta[0], Math.log(bounds.alpha[0])];
    var hi = [bounds.theta[1], Math.log(bounds.alpha[1])];
    function inside(p) { return [clamp(p[0], lo[0], hi[0]), clamp(p[1], lo[1], hi[1])]; }
    function evaluate(p) {
      evaluations++;
      var model = predict(p[0], Math.exp(p[1]));
      return { p: p, model: model, sse: sse(model, obs) };
    }

    // 1. Coarse grid: start point and the objective surface for the chart.
    var thetas = [];
    var lnAlphas = [];
    for (var i = 0; i < GRID; i++) {
      thetas.push(lo[0] + ((hi[0] - lo[0]) * i) / (GRID - 1));
      lnAlphas.push(lo[1] + ((hi[1] - lo[1]) * i) / (GRID - 1));
    }
    var best = null;
    var surface = lnAlphas.map(function (la) {
      return thetas.map(function (th) {
        var e = evaluate([th, la]);
        if (!best || e.sse < best.sse) best = e;
        return Math.sqrt(e.sse / obs.length);
      });
    });

    // 2. Levenberg–Marquardt from the best grid point.
    function jacobian(cur) {
      var cols = [0, 1].map(function (k) {
        var h = 1e-4;
        var step = cur.p[k] + h <= hi[k] ? h : -h;
        var q = cur.p.slice();
        q[k] += step;
        evaluations++;
        var m = predict(q[0], Math.exp(q[1]));
        return m.map(function (v, j) { return (v - cur.model[j]) / step; });
      });
      return obs.map(function (o, j) { return [cols[0][j], cols[1][j]]; });
    }
    function normal(J, cur) {
      var A = [[0, 0], [0, 0]];
      var g = [0, 0];
      J.forEach(function (row, j) {
        var r = obs[j].measured - cur.model[j];
        for (var a = 0; a < 2; a++) {
          g[a] += row[a] * r;
          for (var b2 = 0; b2 < 2; b2++) A[a][b2] += row[a] * row[b2];
        }
      });
      return { A: A, g: g };
    }

    var cur = best;
    var lambda = 1e-2;
    var iterations = 0;
    var done = false;
    while (!done && iterations < MAX_ITER) {
      iterations++;
      var J = jacobian(cur);
      var ne = normal(J, cur);
      var improved = false;
      for (var tries = 0; tries < 12 && !improved; tries++) {
        var A = [[ne.A[0][0] * (1 + lambda), ne.A[0][1]], [ne.A[1][0], ne.A[1][1] * (1 + lambda)]];
        var step = solve2(A, ne.g);
        if (!step) { lambda *= 10; continue; }
        var next = evaluate(inside([cur.p[0] + step[0], cur.p[1] + step[1]]));
        if (next.sse < cur.sse) {
          var gain = (cur.sse - next.sse) / Math.max(cur.sse, 1e-300);
          var moved = Math.abs(next.p[0] - cur.p[0]) + Math.abs(next.p[1] - cur.p[1]);
          cur = next;
          lambda = Math.max(lambda / 10, 1e-12);
          improved = true;
          if (gain < 1e-12 || moved < 1e-10) done = true;
        } else {
          lambda *= 10;
        }
      }
      if (!improved) done = true;
    }

    // 3. Statistics at the optimum.
    var theta = cur.p[0];
    var alpha = Math.exp(cur.p[1]);
    var points = obs.map(function (o, j) {
      return { id: o.id, label: o.label, depth: o.depth, measured: o.measured, model: cur.model[j] };
    });
    var overall = stats(points);

    function boundState(k) {
      var span = hi[k] - lo[k];
      if (cur.p[k] - lo[k] <= BOUND_TOL * span) return 'lower';
      if (hi[k] - cur.p[k] <= BOUND_TOL * span) return 'upper';
      return null;
    }
    var atBound = { theta: boundState(0), alpha: boundState(1) };

    var ci = null;
    var correlation = null;
    var dof = obs.length - 2;
    if (dof > 0) {
      var Jf = jacobian(cur);
      var cov = inverse2(normal(Jf, cur).A);
      if (cov && cov[0][0] > 0 && cov[1][1] > 0) {
        var s2 = cur.sse / dof;
        var sdTheta = Math.sqrt(s2 * cov[0][0]);
        var sdLnAlpha = Math.sqrt(s2 * cov[1][1]);
        var tq = t95(dof);
        ci = {
          theta: [theta - tq * sdTheta, theta + tq * sdTheta],
          alpha: [Math.exp(cur.p[1] - tq * sdLnAlpha), Math.exp(cur.p[1] + tq * sdLnAlpha)]
        };
        correlation = cov[0][1] / Math.sqrt(cov[0][0] * cov[1][1]);
      }
    }

    var ids = [];
    points.forEach(function (p) { if (ids.indexOf(p.id) < 0) ids.push(p.id); });
    var profiles = ids.map(function (id) {
      var subset = points.filter(function (p) { return p.id === id; });
      var st = stats(subset);
      st.id = id;
      st.label = subset[0].label;
      return st;
    });

    return {
      theta: theta,
      alpha: alpha,
      sse: cur.sse,
      n: overall.n,
      rmse: overall.rmse,
      bias: overall.bias,
      nse: overall.nse,
      r2: overall.r2,
      ci: ci,
      correlation: correlation,
      atBound: atBound,
      bounds: { theta: bounds.theta.slice(), alpha: bounds.alpha.slice() },
      ids: ids,
      points: points,
      profiles: profiles,
      surface: { thetas: thetas, alphas: lnAlphas.map(Math.exp), rmse: surface },
      iterations: iterations,
      evaluations: evaluations
    };
  }

  /**
   * Transport parameters from a calibration and the time one application takes
   * to infiltrate: q = W / t, v = q/θ, D = α·v. MODEL.md §12.
   * @param {Object} fit       result of calibrate()
   * @param {number} appDepthMm water per application [mm]
   * @param {number} hours     infiltration time of one application [h]
   */
  function transport(fit, appDepthMm, hours) {
    var q = appDepthMm / 10 / hours;
    var v = q / fit.theta;
    return { q: q, u: v, D: fit.alpha * v, theta: fit.theta };
  }

  return {
    BOUNDS: BOUNDS,
    observations: observations,
    validate: validate,
    calibrate: calibrate,
    transport: transport,
    t95: t95
  };
});
