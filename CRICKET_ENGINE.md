# Cricket engine

Krikbuzz's `demo` is explicitly a simulated T20 match. `server/cricket/engine.js` contains the scoring rules as deterministic state transitions; `outcomes.js` supplies seeded weighted outcomes; `stats.js` derives display figures. The HTTP and WebSocket layer does not calculate cricket rules.

## State and transitions

The innings state lives in `Innings.simulatorState` as JSON. It contains the batting and bowling orders, ends, free-hit state, player figures, extras, over state, partnerships, fall of wickets, and the global match sequence cursor. Team totals and wicket/ball totals are also stored in indexed columns for database queries.

```mermaid
stateDiagram-v2
  [*] --> FirstInnings
  FirstInnings --> SecondInnings: 10 wickets or 120 legal balls
  SecondInnings --> CompletedCycle: chase reached, all out, or 120 legal balls
  CompletedCycle --> NewCycle: persist result, toss, and new innings
  NewCycle --> FirstInnings
```

Each delivery is processed inside the existing advisory-lock transaction. The transaction allocates `Match.currentSequence + 1`, inserts the delivery and commentary, updates the innings JSON and totals, settles an over prediction if needed, and updates the match cursor. WebSocket events are sent only after commit. Ball, commentary, prediction settlement, score and cursor writes share a SQL round trip inside the transaction. Completing the first innings also creates innings two and advances `Match.currentInnings` in that same statement, avoiding a separate lifecycle transaction between innings. The single recursive scheduler uses a monotonic deadline and configurable `SIMULATION_INTERVAL_MS` (default 1,500 ms); it waits for each transaction to finish, then schedules at the next deadline or immediately after lifecycle work. It never overlaps ticks or emits catch-up bursts. Database advisory locking and the persisted lease coordinate multiple processes.

## Delivery generation and scoring

The outcome generator uses a seeded PRNG and readable powerplay, middle, and death phase weights. It adjusts boundary and wicket weights for batter/bowler factors, chase pressure, and wickets. Wide and no-ball penalties are separated from completed runs. Byes and leg byes are legal deliveries when played without an illegal penalty and are not charged to the bowler.

Six legal balls finish an over. Illegal balls keep the over open. Odd completed runs rotate the ends; penalty runs alone do not. Ends swap after the sixth legal delivery. A no-ball creates a free hit; wides and no-balls preserve it, and a legal ball consumes it. The supported free-hit dismissal is run out. Supported dismissals are bowled, caught, LBW, run out, and stumped where the delivery type permits. Bowler maiden and current-over conceded-run counters are maintained incrementally in the persisted simulator state; legacy state gets a one-time grouped delivery aggregation when those fields are absent.

New innings persist a target of first-innings score plus one. Chases stop as soon as the target is reached. Full innings stop at ten wickets or 120 legal balls. A cycle result and margin are stored before the next cycle is created, and `Match.currentSequence` is never reset.

## Statistics

Overs are formatted with integer quotient and remainder (for example `16.3` means 99 legal balls). Current and required run rates, batting strike rates, and bowling economies guard zero denominators. Batter balls exclude wides; bowler runs exclude byes and leg byes. Wickets credited to bowlers exclude run outs. Maidens require six legal balls and zero runs conceded to that bowler. Extras and partnerships are kept in the innings state; fall-of-wicket data is stored at each dismissal.

The API exposes the live snapshot, `/scorecard`, `/stats`, `/innings`, and `/history`. A ball keeps the compatibility fields (`type: ball`, `seq`, `batsman`, `runs`, `isLegal`, and totals) and adds extras, dismissal, and free-hit details. Additional wicket/over/innings events carry the same sequence and must not be counted as deliveries.

## Existing data and limitations

The additive migration adds explicit extras, completed-run, dismissed-player, free-hit, toss, and result columns. Existing deliveries are not rewritten. Legacy innings without detailed engine JSON keep their team totals, but missing old player/dismissal facts are not invented; scorecard detail becomes available as the engine records the new innings state. A resumed legacy innings starts detailed player figures from the recorded state boundary.

Run-out crossing and unusual overthrow/boundary combinations are simplified. Retired hurt, obstructing the field, timed out, penalty runs, super overs, rain-adjusted targets, and no-ball dismissal edge cases beyond run out are not modeled. This is a deterministic demo simulator, not an official scoring provider. Outcome weights use coarse role-based batting/bowling factors and phase aggression; there are no stored player-specific ability ratings.

## Tests

Run `npm run test:cricket`. It covers delivery legality, extras, free hits, strike changes, wickets, rate formulas, innings completion, bowler constraints, sequence handling, partnerships, fall of wickets, and seeded full-match simulations. The suite runs 1,000 complete matches in memory and checks score reconciliation, legal-ball/wicket caps, bowler delivery totals, and completion. Database integration remains covered by the isolated schema auth suite when PostgreSQL is reachable.
