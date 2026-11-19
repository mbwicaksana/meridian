# Deploy preflight rejection

An initial broadcast explicitly rejected by every configured RPC during transaction
simulation is classified as definite preflight rejection. Network errors/timeouts,
mixed RPC outcomes, later rebroadcast errors, prior finalized transactions and
wide-range partial deployment retain conservative submission handling.

For a single-transaction standard deploy with this proof, the reservation is
released as failed_pre_submit rather than confirmation_pending. The failed pool
remains subject to the normal deploy-session attempt limit; normal next-candidate
policy applies. No blind transaction replacement is introduced.

Screening report status is enforced from the actual tool result after LLM output:
pending displays DEPLOY PENDING; failed displays NO DEPLOY; only success retains
DEPLOYED. The original signed transaction journal and RPC observations remain for audit.
