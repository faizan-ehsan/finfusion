# ADR-001 — Rust for performance-critical engines

- **Status:** Accepted
- **Date:** 2026-07-09
- **Context phase:** Phase 0

## Context

The spot matching engine, derivatives engine, and risk/liquidation engine must hit strict latency targets (≥50,000 orders/sec on a single market, p50 in-process match < 1 ms, deterministic order-book rebuild after crash under load). The rest of the platform is Node.js/NestJS, but Node's single-threaded event loop and garbage collector make sub-millisecond, jitter-free matching hard to guarantee.

## Decision

Implement the matching, derivatives, and risk engines in **Rust** (in `engines/`), communicating with the NestJS services over gRPC / an event log. The remaining ~50 domain services stay in Node/NestJS for developer velocity and ecosystem fit.

Considered alternatives:
- **Go** — good concurrency and simpler than Rust, but GC pauses (even if small) are undesirable in the hot matching path; less control over memory layout.
- **Node/NestJS everywhere** — simplest, but cannot reliably meet the latency/determinism targets.
- **C++** — maximal control but higher memory-safety risk and slower iteration.

## Consequences

- **+** Deterministic, low-latency, memory-safe engines; no GC pauses in the hot path; strong fit for event-sourced deterministic replay.
- **+** Property-based testing ecosystem (proptest) suits engine invariants (no crossed book, quantity conservation).
- **−** A second language/toolchain (Cargo) and a Rust learning curve.
- **−** Cross-language boundary (gRPC/protobuf) between Node services and Rust engines to design and test.
- Mitigation: engines are isolated behind clear gRPC/event contracts; only a small, well-tested surface is Rust.
