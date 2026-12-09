"use strict";

/**
 * Adaptive-epsilon clustering checks.
 *
 * The claims under test are the ones the module makes about itself: the radius
 * is derived from the store rather than fixed, the derivation is auditable
 * (`k`, `kneeIndex`, `samples`), the clamp bounds a degenerate curve, and
 * single-linkage catches the transitive chain that pairwise rejection misses.
 *
 * Fixtures are built from words, because the store only has text: similarity is
 * Jaccard over content words, so every expected number below is a small fraction
 * with an exact value.
 */

const { describe, it } = require("node:test");
const assert = require("node:assert/strict");

const admission = require("../src/admission.cjs");

/** Three entries, pairwise 0.75 similar — below the 0.8 pairwise threshold. */
const tight = [
  "User prefers TypeScript for all new backend services",
  "User prefers TypeScript for all new frontend services",
  "User prefers TypeScript for all new internal services",
];

/** Five entries sharing no content word with anything else. */
const distinct = [
  "Ships releases every thursday morning",
  "Files tickets in Linear weekly",
  "Reviews pull requests on fridays",
  "Uses pnpm workspaces locally",
  "Keeps secrets out of dotfiles",
];

describe("adaptiveEpsilon", () => {
  it("separates a tight group from the rest of the store", () => {
    const store = tight.concat(distinct);
    const result = admission.adaptiveEpsilon(store);

    assert.equal(result.samples.length, store.length, "one sample per entry");
    assert.equal(result.k, 3, "k defaults to min(3, n - 1)");
    assert.ok(result.kneeIndex >= 0 && result.kneeIndex <= 2, `knee ${result.kneeIndex} should sit in the tight group`);
    assert.ok(
      result.eps >= admission.CLUSTER_DEFAULTS.minEps &&
        result.eps <= admission.CLUSTER_DEFAULTS.maxEps,
      `eps ${result.eps} should stay inside the clamp`,
    );
    assert.ok(result.eps > 0.25, `eps ${result.eps} should sit between the tight group and the outliers`);

    // Sorted, so the curve is a curve and not just a bag of numbers.
    const sorted = result.samples.slice().sort((a, b) => a - b);
    assert.deepEqual(result.samples, sorted);

    // The claim that matters: this epsilon separates them.
    const clusters = admission.clusterEntries(store);
    assert.deepEqual(clusters.clusters[0], [0, 1, 2]);
    for (let index = 3; index < store.length; index += 1) {
      assert.deepEqual(clusters.clusters[index - 2], [index], `entry ${index} should stand alone`);
    }
  });

  it("reads a knee off a curve that has one", () => {
    // Five mutual near-duplicates (0.75 similar, distance 0.25) plus three
    // outliers: the k-distance curve is a low plateau then a jump, so the knee
    // lands on the top of the plateau rather than at either end.
    const group = ["alpha", "bravo", "charlie", "delta", "echo"].map(
      (suffix) => `kafka postgres argocd terraform helm vault ${suffix}`,
    );
    const result = admission.adaptiveEpsilon(group.concat(distinct.slice(0, 3)));

    assert.equal(result.k, 3);
    assert.equal(result.kneeIndex, 4, "the knee is the last sample of the tight plateau");
    assert.equal(result.eps, 0.25, "eps is the plateau distance, not the outlier distance");
    assert.equal(admission.clusterEntries(group.concat(distinct.slice(0, 3))).clusters[0].length, 5);
  });

  it("clamps a store too small to derive anything", () => {
    const single = admission.adaptiveEpsilon([tight[0]]);
    assert.deepEqual(single, { eps: admission.EPS_NEUTRAL, k: 0, kneeIndex: -1, samples: [] });
    assert.equal(single.eps, 0.2, "the neutral epsilon is the distance form of today's 0.8");

    // The window is an option, and the fallback is clamped like everything else.
    assert.equal(admission.adaptiveEpsilon([tight[0]], { minEps: 0.3 }).eps, 0.3);
    assert.equal(admission.adaptiveEpsilon([tight[0]], { minEps: 0.05, maxEps: 0.1 }).eps, 0.1);
  });

  it("clamps an all-identical store down to minEps", () => {
    const identical = ["identical fact about pnpm workspaces", "identical fact about pnpm workspaces", "identical fact about pnpm workspaces"];
    const result = admission.adaptiveEpsilon(identical);
    assert.deepEqual(result.samples, [0, 0, 0], "identical entries are zero apart");
    assert.equal(result.eps, admission.CLUSTER_DEFAULTS.minEps);
    assert.equal(result.eps, 0.15);

    // With the floor removed the same curve is allowed to say 0.
    assert.equal(admission.adaptiveEpsilon(identical, { minEps: 0 }).eps, 0);

    // Still one cluster: identical entries are the extreme case of near-duplicate.
    assert.deepEqual(admission.clusterEntries(identical).clusters, [[0, 1, 2]]);
  });

  it("orders an inverted window instead of throwing", () => {
    const result = admission.adaptiveEpsilon(tight, { minEps: 0.5, maxEps: 0.1 });
    assert.ok(result.eps >= 0.1 && result.eps <= 0.5, `eps ${result.eps} should obey the narrowed window`);
  });
});

describe("clusterEntries", () => {
  it("groups near-duplicates and leaves everything else apart", () => {
    const store = tight.concat(distinct);
    const result = admission.clusterEntries(store);
    assert.deepEqual(result.clusters, [[0, 1, 2], [3], [4], [5], [6], [7]]);
    assert.equal(result.total, 8);
    assert.equal(result.considered, 8);
    assert.equal(result.truncated, false);
    assert.equal(result.threshold, 1 - result.eps, "the floor is the distance threshold, inverted");
  });

  it("clusters a transitive chain the pairwise rule rejects nothing for", () => {
    const chain = [
      "kafka postgres argocd terraform helm vault",
      "kafka postgres argocd terraform helm flux",
      "kafka postgres argocd terraform flux cilium",
      distinct[0],
    ];
    // a~b and b~c clear the floor; a~c does not. No pair is 0.8 similar, so
    // pairwise admission would let all three coexist.
    assert.ok(admission.similarity(chain[0], chain[1]) < admission.NEAR_DUPLICATE);
    assert.ok(admission.similarity(chain[1], chain[2]) < admission.NEAR_DUPLICATE);
    assert.ok(admission.similarity(chain[0], chain[2]) < 0.65, "the ends of the chain are further apart than the floor");

    assert.deepEqual(admission.clusterEntries(chain).clusters, [[0, 1, 2], [3]]);
  });

  it("reports truncation rather than sampling silently", () => {
    const six = ["aa bb cc", "aa bb dd", "aa bb ee", "zz yy xx", "zz yy ww", "qq rr ss"];
    const result = admission.clusterEntries(six, { maxEntries: 4 });
    assert.equal(result.truncated, true);
    assert.equal(result.total, 6);
    assert.equal(result.considered, 4);
    assert.equal(result.clusters.length, 4, "only the considered prefix is clustered");
    assert.equal(result.comparisons, 6, "4·3/2 comparisons, not the full 15");

    // The default cap is 400 entries, and it is not reached here.
    assert.equal(admission.CLUSTER_DEFAULTS.maxEntries, 400);
    assert.equal(admission.clusterEntries(six).truncated, false);
  });

  it("lets an explicit epsilon override the derived one", () => {
    const store = tight.concat(distinct);
    const wide = admission.clusterEntries(store, { eps: 0.5 });
    assert.equal(wide.eps, 0.5);
    const narrow = admission.clusterEntries(store, { eps: 0.01 });
    assert.equal(narrow.clusters.length, store.length, "nothing is within 0.99 similarity");
  });

  it("does not throw on hostile input", () => {
    assert.deepEqual(admission.clusterEntries([]).clusters, []);
    assert.deepEqual(admission.clusterEntries(null).clusters, []);
    assert.deepEqual(admission.clusterEntries("not a store").clusters, []);
    assert.deepEqual(admission.clusterEntries(undefined).clusters, []);

    // Non-string entries are coerced to text, keep their index, and simply fail
    // to resemble anything.
    const mixed = admission.clusterEntries([null, 42, {}, "kafka postgres argocd"]);
    assert.deepEqual(mixed.clusters, [[0], [1], [2], [3]]);
    assert.ok(Number.isFinite(mixed.eps));

    // Records are read through `entryText`, like everywhere else in admission.
    const records = admission.clusterEntries([{ id: 1, text: tight[0] }, { id: 2, text: tight[1] }, { id: 3, text: tight[2] }]);
    assert.deepEqual(records.clusters, [[0, 1, 2]]);

    const empty = admission.adaptiveEpsilon([]);
    assert.deepEqual(empty, { eps: admission.EPS_NEUTRAL, k: 0, kneeIndex: -1, samples: [] });
    assert.ok(Number.isFinite(admission.adaptiveEpsilon([null, null]).eps));
  });
});
