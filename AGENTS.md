# Project architecture rules

- Apply database schema and access-policy changes through Lovable Database migrations; keep the generated Drizzle migration history so applied changes remain traceable.
- Keep Slide 5 browser execution in its isolated local-runtime layer, mapping compiler/runtime output back to diagnostics so supported runs remain independent of backend execution.