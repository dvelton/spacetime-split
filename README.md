# Spacetime Split

Spacetime Split lets anyone trigger two real internet events on opposite sides of Earth and see why relativity does not give them a universal order.

Visit **https://dvelton.github.io/spacetime-split/** and press **Split spacetime**. No account, location permission, special hardware, or paid hosting is required.

## What happens when you press the button

1. The page asks public [Globalping](https://globalping.io/) probes in Ashburn and Sydney to fetch the same unique file.
2. The file is hosted on GitHub Pages, which uses Fastly's global edge network.
3. Fastly's [`X-Timer`](https://www.fastly.com/documentation/reference/http/http-headers/X-Timer/) header reports when each edge first received its request. [`X-Served-By`](https://www.fastly.com/documentation/reference/http/http-headers/X-Served-By/) identifies the edge location.
4. The page creates four events at each edge in one short window and selects the closest cross-edge pair. It then checks whether the events are too far apart for either to have affected the other.
5. Move the observer control to watch the reported order reverse under a Lorentz transformation.

The two events are physical request arrivals at Fastly points of presence. This is more than timing a round-trip ping: the experiment compares two distant events and lets the user change the reference frame used to order them.

## What a successful result means

The result reports a **clock-disagreement allowance**. For example:

> The events remain spacelike unless the two Fastly clocks disagree by more than 31.8 ms.

That number is the remaining light-travel time after subtracting the reported event gap and conservative location uncertainty. A larger number is a stronger result.

Fastly documents microsecond timestamp precision but does not publish an accuracy guarantee between points of presence. Spacetime Split therefore makes a conditional claim, not a laboratory certification. The downloaded evidence includes that limitation, every accepted or rejected sample, the public Globalping measurement IDs, the parsed Fastly headers, and every raw API response that was returned.

## The calculation

The site converts nominal edge coordinates into an Earth-centered inertial frame and uses straight-line distance through space, not distance along Earth's surface.

```text
conservative light time =
  (event distance - location uncertainty) / speed of light

clock-disagreement allowance =
  conservative light time - absolute reported time gap
```

The interface calls a result strong only when at least 20 ms of allowance remains. Selecting the closest pair is part of the experiment design: all eight events were caused by the same click and remain in the downloaded evidence. If no pair reaches the threshold, the round is shown as inconclusive.

Fastly timestamps can exhibit a formatting quirk around half-second boundaries: values in the upper half of a second may display a rounded-up integer second with the original fractional part. The parser checks both possible interpretations against the response's independent HTTP `Date` header and Fastly's reported edge duration. If both remain possible, it rejects the sample. It also rejects timestamps within 1 ms of the boundary and requires authenticated TLS, HTTP 200, and the exact pulse-file body. The behavior and tests are in [`web/protocol.js`](web/protocol.js) and [`tests/unit/protocol.test.js`](tests/unit/protocol.test.js).

## Run locally

Requirements:

- Node.js 22 or newer
- Google Chrome or Chromium for the browser test

No package installation is needed.

```bash
git clone https://github.com/dvelton/spacetime-split.git
cd spacetime-split
npm test
npm run dev
```

Open http://127.0.0.1:43173. The local harness uses deterministic mock Globalping responses, so development and tests do not consume public measurement capacity.

## Project structure

| Path | Purpose |
| --- | --- |
| `web/` | Complete static GitHub Pages application |
| `web/protocol.js` | Fastly parsing, coordinate conversion, interval analysis, and Lorentz transformation |
| `scripts/test-harness.js` | Local site server and deterministic mock Globalping API |
| `scripts/browser-test.js` | Dependency-free Chrome DevTools Protocol browser test |
| `tests/unit/` | Protocol and failure-boundary tests |

## Public-service limits

- An anonymous Globalping user receives 250 free tests per hour per IP under its current published limits.
- One Spacetime Split run uses eight tests: four events at each location.
- The site checks the remaining allowance before starting. If fewer than eight tests remain, it disables the button and shows the reset countdown instead of launching a doomed round.
- Globalping says measurements are typically available for about six months.
- The site does not proxy visitors, pool identities, or try to bypass rate limits.
- GitHub Pages, Globalping, and Fastly can change their APIs or infrastructure. The validation code rejects unexpected probes, POPs, targets, round identifiers, and response formats rather than guessing.

## Scientific limits

- The experiment depends on the relative accuracy of two Fastly edge clocks. Fastly has not published the bound needed to make the result unconditional.
- POP coordinates are metro-area estimates, not surveyed rack locations. The calculation subtracts 50 km of uncertainty for Virginia and 75 km for Sydney.
- The public records are evidence snapshots, not cryptographically signed timestamps. Measurement IDs can be checked against Globalping while they remain available.
- Shared links retain all eight public measurement IDs. The site fetches the complete window, reapplies every rejection rule, and recomputes the closest pair before showing the result; expired, incomplete, or altered links are labeled unverified and do not receive a physics verdict.
- A round with a partially allocated manifest remains downloadable but cannot produce a verified share link.
- The interface applies special relativity to the event pair. It does not model gravitational time dilation or attempt laboratory-grade metrology.

## License

MIT. See [LICENSE](LICENSE).
