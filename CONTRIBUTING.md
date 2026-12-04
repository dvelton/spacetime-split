# Contributing

Issues and pull requests are welcome. Preserve these scientific and operational constraints:

- Describe results as conditional unless a published inter-POP clock-accuracy bound is added.
- Show the clock disagreement that would invalidate the spacelike result.
- Treat unexpected probes, POPs, timestamps, targets, and round identifiers as errors.
- Keep public API use within documented anonymous limits.
- Do not add a package dependency when a small standard-library implementation is practical.

Run the checks before opening a pull request:

```bash
npm test
```

The test suite requires Node.js 22 or newer and Chrome or Chromium. It does not download packages or contact Globalping.
