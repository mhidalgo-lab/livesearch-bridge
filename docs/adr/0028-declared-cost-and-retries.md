# ADR-0028: Declared cost does not count retries

- Status: Accepted (2027-01-01)
- Date: 2027-01-01
- Amends: ADR-0009 (the definition of `cost`)

## Context

ADR-0009 defines `cost` as the most upstream requests one call can make, and also allows up to three attempts per
request. Both cannot hold: `list_search_attributes` declares 1, and two `503` answers before a good one make it three
requests. The tests measured successful calls only. Nothing was exceeded: every attempt spends the call budget and
passes the credential limiter and the daily quota.

## Decision

- `cost` is the most requests one call makes **when none has to be retried**. It decides which tools a call budget can
  offer, and it is the number in tool descriptions and the reference.
- The **call budget** is the hard limit on attempts, retries included. A retry happens only while the budget allows it;
  when it does not, the call fails with the upstream's error.
- Mutations are still never retried (hard rule 9), so a write tool's cost is also its number of attempts.

## Alternatives

- *Cap the attempts of a call at its declared cost.* A tool of cost 1 could then never retry, which is what retries are
  for.
- *Declare three times the cost.* True, but it would hide most tools under ordinary budgets for a case that is rare.

## Consequences

Hard rule 8 is reworded. Tests cover the retry case: attempts may pass `cost`, never the budget.
