# 0038 · Models are a registry, and routing is deterministic behind an interface

Date: 2026-12-06
Status: accepted

## Context

The factory is moving from one provider's models to a local model (Qwen3.8-27B at a 2-bit quantisation, through Colibri) with cloud models for the hard cases. The captain expects the local model to change, and an earlier brief wanted an optional learned router (Jev) left possible. Measured on the lab, the local model is slow, and thinking off makes a small task about four times faster; its speed is a property of the registry entry, not of the code.

## Decision

Models are entries in a versioned registry on the lab, with how each is reached and how its thinking is switched off. The default local model, the cloud providers and the limits are settings the captain edits in Settings, and changing the default asks for confirmation and says which tasks it affects. No source file outside a test fixture names a model; every surface shows the name the worker actually used. Routing, meaning local first, one local session at a time and escalation after the correction limit, is a deterministic policy behind an interface another router can implement later. No router other than the deterministic one is part of this decision.

## Consequences

Replacing the local model is a registry entry and a confirmation, not a code change. Usage figures say whether the provider reported them or Kinas estimated them. Enforced, once Slice 10 lands, by the grep guard for model names and the unmarked-figure test (build spec §11.5, test 32).
