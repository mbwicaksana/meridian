# Re-anchor expired deploy replacements

Standard create-and-add replacements previously stopped with
`retry_range_changed` whenever the active bin moved. They now refresh SDK pool
state and translate the already validated bin width to the new active bin.
Prices and reported coverage are updated with the transaction bounds. Range
coverage and bin-array initialization checks run before accepting the translation.

Only the existing finalized-expiry/absent-signature/absent-account/complete-wallet
reconciliation path reaches replacement. The two-replacement budget, fresh age
policy, balance and blackout checks remain in effect. This does not implement a
full market/indicator re-screen inside the replacement loop.

Validation: range regression, 14 transaction reliability tests, 5 entry eligibility
tests, JavaScript syntax and diff checks. Live execution success is not established
by these tests.
