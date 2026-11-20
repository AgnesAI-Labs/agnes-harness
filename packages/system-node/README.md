# Node system primitives

## Private continuity witnesses

`openObserverContinuityStore` serializes private witness operations on its admitted
root. `write(key, value, signal, expected?)` retains its existing semantics:
omitted or undefined expected values allow replacement; null is a value to match.
`writeIfAbsent(key, value, signal)` uses exclusive publication on that same owner.
An existing head, including an equal value, remains unchanged and refuses with
`observerContinuityWitnessChanged`. Creation always waits for its original work
and cleanup to drain before settling after cancellation, including when ordinary
writes use the default early-cancellation behavior. After an uncertain result,
the owning backend must read back and validate its original enrollment; creation
does not establish source continuity or authorization by itself.
