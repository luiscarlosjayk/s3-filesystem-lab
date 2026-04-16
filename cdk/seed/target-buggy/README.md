# self-healing-demo-target

Placeholder for the target Lambda source. Replaced by Phase 2 with:
- `Cargo.toml`
- `src/main.rs` (Rust Lambda handler with a deliberate serde contract bug)
- `target.yaml` (CFN template the pipeline deploys)
- `buildspec.yml` (CodeBuild instructions: cargo test + cargo lambda build)

The CDK stack seeds this directory into CodeCommit on first deploy via
`codecommit.Code.fromDirectory('../seed/target-buggy')`.
