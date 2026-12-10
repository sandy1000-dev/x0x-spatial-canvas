// Shared pass/fail reporting for the test scripts in scripts/.
// Each check is [label, () => boolean]. A check that throws counts as a failure.
// Sets process.exitCode = 1 on any failure so run-tests.mjs (and CI) can tell.
export function verdict(R, checks) {
  const failed = [];
  if (R && R.error) failed.push(`test stopped early: ${R.error}`);
  for (const [label, fn] of checks) {
    let ok = false;
    try { ok = !!fn(); } catch {}
    if (!ok) failed.push(label);
  }
  if (failed.length) {
    console.log(`\nFAIL: ${failed.length} of ${checks.length} checks failed`);
    for (const f of failed) console.log("  ✗ " + f);
    process.exitCode = 1;
  } else {
    console.log(`\nPASS: all ${checks.length} checks passed`);
  }
}

// True when every value in an object (or array) is strictly true.
export const allTrue = (o) => !!o && Object.values(o).length > 0 && Object.values(o).every((v) => v === true);
// True when a privacy scan found the public card but none of the restricted content.
export const cleanScan = (s) => !!s && typeof s === "object" && s.publicCard === true &&
  Object.entries(s).every(([k, v]) => k === "publicCard" || v === false);
