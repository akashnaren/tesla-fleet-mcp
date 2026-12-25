#!/usr/bin/env python3
"""SMT checks for safety, auth isolation, and OAuth refresh invariants.

Z3 proves the models in this file, not the TypeScript sources. CI also runs
exhaustive differential tests that compare the live TypeScript functions to
these same decision rules and fail on drift.
"""

from __future__ import annotations

import sys

try:
    from z3 import (
        And,
        Bool,
        BoolVal,
        If,
        Implies,
        Int,
        Not,
        Or,
        Solver,
        sat,
        unsat,
    )
except ImportError as error:  # pragma: no cover - operator environment
    sys.stderr.write("z3-solver is required for npm run verify. Install with: pip install z3-solver\n")
    raise SystemExit(2) from error


PROOFS: list[str] = []


def prove_unsat(name: str, solver: Solver) -> None:
    result = solver.check()
    if result != unsat:
        raise AssertionError(f"{name}: expected UNSAT, got {result}")
    PROOFS.append(f"UNSAT {name}")
    print(f"UNSAT {name}")


def prove_sat(name: str, solver: Solver) -> None:
    result = solver.check()
    if result != sat:
        raise AssertionError(f"{name}: expected SAT, got {result}")
    PROOFS.append(f"SAT {name}")
    print(f"SAT {name}")


def effective_read_only(global_ro, client_ro_set, client_ro):
    return Or(global_ro, And(client_ro_set, client_ro))


def effective_allow_sensitive(global_sens, client_sens_set, client_sens):
    # Restrictive merge: a client may disable sensitive commands, never enable them.
    return And(global_sens, Or(Not(client_sens_set), client_sens))


def command_allowed(
    *,
    blocked,
    level_read,
    level_sensitive,
    global_ro,
    client_ro_set,
    client_ro,
    global_sens,
    client_sens_set,
    client_sens,
    confirm,
):
    read_only = effective_read_only(global_ro, client_ro_set, client_ro)
    allow_sensitive = effective_allow_sensitive(global_sens, client_sens_set, client_sens)
    mutating_ok = And(
        Not(read_only),
        Or(Not(level_sensitive), allow_sensitive),
        confirm,
    )
    return And(Not(blocked), Or(level_read, mutating_ok))


def safety_symbols():
    return {
        "blocked": Bool("blocked"),
        "level_read": Bool("level_read"),
        "level_sensitive": Bool("level_sensitive"),
        "global_ro": Bool("global_ro"),
        "client_ro_set": Bool("client_ro_set"),
        "client_ro": Bool("client_ro"),
        "global_sens": Bool("global_sens"),
        "client_sens_set": Bool("client_sens_set"),
        "client_sens": Bool("client_sens"),
        "confirm": Bool("confirm"),
        "global_blocked": Bool("global_blocked"),
        "client_blocked": Bool("client_blocked"),
    }


def add_safety_domain(solver: Solver, symbols: dict) -> None:
    solver.add(Implies(symbols["level_read"], Not(symbols["level_sensitive"])))
    solver.add(symbols["blocked"] == Or(symbols["global_blocked"], symbols["client_blocked"]))


def prove_safety() -> None:
    symbols = safety_symbols()
    allowed = command_allowed(**{key: symbols[key] for key in (
        "blocked",
        "level_read",
        "level_sensitive",
        "global_ro",
        "client_ro_set",
        "client_ro",
        "global_sens",
        "client_sens_set",
        "client_sens",
        "confirm",
    )})

    blocked = Solver()
    add_safety_domain(blocked, symbols)
    blocked.add(symbols["blocked"], allowed)
    prove_unsat("safety.blocked_never_executes", blocked)

    read_only = Solver()
    add_safety_domain(read_only, symbols)
    read_only.add(Not(symbols["level_read"]))
    read_only.add(effective_read_only(symbols["global_ro"], symbols["client_ro_set"], symbols["client_ro"]))
    read_only.add(allowed)
    prove_unsat("safety.read_only_blocks_mutating", read_only)

    sensitive = Solver()
    add_safety_domain(sensitive, symbols)
    sensitive.add(symbols["level_sensitive"])
    sensitive.add(
        Not(
            And(
                effective_allow_sensitive(symbols["global_sens"], symbols["client_sens_set"], symbols["client_sens"]),
                symbols["confirm"],
                Not(symbols["blocked"]),
                Not(effective_read_only(symbols["global_ro"], symbols["client_ro_set"], symbols["client_ro"])),
            )
        )
    )
    sensitive.add(allowed)
    prove_unsat("safety.sensitive_requires_allow_and_confirm", sensitive)

    widen_ro = Solver()
    widen_ro.add(symbols["global_ro"])
    widen_ro.add(Not(effective_read_only(symbols["global_ro"], symbols["client_ro_set"], symbols["client_ro"])))
    prove_unsat("safety.client_cannot_widen_read_only", widen_ro)

    widen_sens = Solver()
    widen_sens.add(Not(symbols["global_sens"]))
    widen_sens.add(effective_allow_sensitive(symbols["global_sens"], symbols["client_sens_set"], symbols["client_sens"]))
    prove_unsat("safety.client_cannot_widen_allow_sensitive", widen_sens)

    drop_block = Solver()
    drop_block.add(symbols["global_blocked"])
    drop_block.add(Not(symbols["blocked"]))
    drop_block.add(symbols["blocked"] == Or(symbols["global_blocked"], symbols["client_blocked"]))
    prove_unsat("safety.client_cannot_remove_global_block", drop_block)

    command_ok = Solver()
    add_safety_domain(command_ok, symbols)
    command_ok.add(Not(symbols["blocked"]))
    command_ok.add(Not(symbols["level_read"]))
    command_ok.add(Not(symbols["level_sensitive"]))
    command_ok.add(Not(symbols["global_ro"]))
    command_ok.add(Not(symbols["client_ro_set"]))
    command_ok.add(symbols["confirm"])
    command_ok.add(allowed)
    prove_sat("safety.ordinary_command_can_execute", command_ok)

    sensitive_ok = Solver()
    add_safety_domain(sensitive_ok, symbols)
    sensitive_ok.add(Not(symbols["blocked"]))
    sensitive_ok.add(symbols["level_sensitive"])
    sensitive_ok.add(Not(symbols["global_ro"]))
    sensitive_ok.add(Not(symbols["client_ro_set"]))
    sensitive_ok.add(symbols["global_sens"])
    sensitive_ok.add(Not(symbols["client_sens_set"]))
    sensitive_ok.add(symbols["confirm"])
    sensitive_ok.add(allowed)
    prove_sat("safety.sensitive_command_can_execute", sensitive_ok)

    broken = Solver()
    add_safety_domain(broken, symbols)
    broken_allowed = Or(allowed, symbols["blocked"])
    broken.add(symbols["blocked"], broken_allowed)
    prove_sat("safety.broken_blocked_rule_is_caught", broken)


def prove_auth() -> None:
    token_present = Bool("token_present")
    token_valid = Bool("token_valid")
    host_allowed = Bool("host_allowed")
    origin_present = Bool("origin_present")
    origin_allowed = Bool("origin_allowed")
    vin_restricted = Bool("vin_restricted")
    vin_allowed = Bool("vin_allowed")
    session_present = Bool("session_present")
    session_owner_matches = Bool("session_owner_matches")

    authenticated = And(token_present, token_valid)
    origin_ok = Or(Not(origin_present), origin_allowed)
    request_ok = And(authenticated, host_allowed, origin_ok)
    vin_ok = Or(Not(vin_restricted), vin_allowed)
    session_ok = Or(Not(session_present), session_owner_matches)
    access = And(request_ok, vin_ok, session_ok)

    missing = Solver()
    missing.add(Not(token_present), access)
    prove_unsat("auth.missing_token_denied", missing)

    invalid = Solver()
    invalid.add(Not(token_valid), access)
    prove_unsat("auth.invalid_token_denied", invalid)

    bad_host = Solver()
    bad_host.add(Not(host_allowed), access)
    prove_unsat("auth.disallowed_host_denied", bad_host)

    bad_origin = Solver()
    bad_origin.add(origin_present, Not(origin_allowed), access)
    prove_unsat("auth.disallowed_origin_denied", bad_origin)

    bad_vin = Solver()
    bad_vin.add(vin_restricted, Not(vin_allowed), access)
    prove_unsat("auth.disallowed_vin_denied", bad_vin)

    stolen_session = Solver()
    stolen_session.add(session_present, Not(session_owner_matches), access)
    prove_unsat("auth.foreign_session_denied", stolen_session)

    allowed = Solver()
    allowed.add(token_present, token_valid, host_allowed, origin_present, origin_allowed)
    allowed.add(vin_restricted, vin_allowed, session_present, session_owner_matches, access)
    prove_sat("auth.valid_request_can_proceed", allowed)

    broken = Solver()
    broken_access = Or(access, Not(token_present))
    broken.add(Not(token_present), broken_access)
    prove_sat("auth.broken_missing_token_rule_is_caught", broken)


def prove_oauth() -> None:
    steps = 5
    stored = [Int(f"stored_{i}") for i in range(steps + 1)]
    cached = [Int(f"cached_{i}") for i in range(steps + 1)]
    inflight = [Bool(f"inflight_{i}") for i in range(steps + 1)]
    start = [Bool(f"start_{i}") for i in range(steps)]
    succeed = [Bool(f"succeed_{i}") for i in range(steps)]
    fail = [Bool(f"fail_{i}") for i in range(steps)]
    stale_write = [Bool(f"stale_write_{i}") for i in range(steps)]

    def transition_constraints(solver: Solver, allow_fail_wipe: bool = False, allow_overlap: bool = False) -> None:
        solver.add(stored[0] == 1, cached[0] == 1, inflight[0] == BoolVal(False))
        for i in range(steps):
            if not allow_fail_wipe:
                solver.add(stored[i] >= 1)
            actions = [start[i], succeed[i], fail[i], stale_write[i]]
            solver.add(Or(*actions))
            solver.add(If(start[i], 1, 0) + If(succeed[i], 1, 0) + If(fail[i], 1, 0) + If(stale_write[i], 1, 0) == 1)
            if not allow_overlap:
                solver.add(Implies(start[i], Not(inflight[i])))
            solver.add(Implies(succeed[i], inflight[i]))
            solver.add(Implies(fail[i], inflight[i]))
            solver.add(
                inflight[i + 1]
                == If(start[i], BoolVal(True), If(Or(succeed[i], fail[i]), BoolVal(False), inflight[i]))
            )
            if allow_fail_wipe:
                solver.add(stored[i + 1] == If(succeed[i], stored[i] + 1, If(fail[i], 0, stored[i])))
            else:
                solver.add(stored[i + 1] == If(succeed[i], stored[i] + 1, stored[i]))
            solver.add(cached[i + 1] == If(succeed[i], stored[i] + 1, cached[i]))
            solver.add(Implies(stale_write[i], stored[i + 1] == stored[i]))
            solver.add(Not(And(stale_write[i], stored[i + 1] < stored[i])))

    single_flight = Solver()
    transition_constraints(single_flight)
    overlap = Or(*[And(start[i], inflight[i]) for i in range(steps)])
    single_flight.add(overlap)
    prove_unsat("oauth.single_flight", single_flight)

    monotonic = Solver()
    transition_constraints(monotonic)
    decreased = Or(*[stored[i + 1] < stored[i] for i in range(steps)])
    monotonic.add(decreased)
    prove_unsat("oauth.stored_token_monotonic", monotonic)

    fail_keeps = Solver()
    transition_constraints(fail_keeps)
    wiped = Or(*[And(fail[i], stored[i + 1] != stored[i]) for i in range(steps)])
    fail_keeps.add(wiped)
    prove_unsat("oauth.failed_refresh_keeps_stored_token", fail_keeps)

    stale = Solver()
    transition_constraints(stale)
    clobber = Or(*[And(stale_write[i], stored[i + 1] != stored[i]) for i in range(steps)])
    stale.add(clobber)
    prove_unsat("oauth.stale_write_cannot_clobber_rotated_token", stale)

    rotate = Solver()
    transition_constraints(rotate)
    rotate.add(start[0], succeed[1], stored[2] == 2, cached[2] == 2)
    prove_sat("oauth.successful_refresh_can_rotate", rotate)

    broken_overlap = Solver()
    transition_constraints(broken_overlap, allow_overlap=True)
    broken_overlap.add(start[0], inflight[0] == BoolVal(False))
    broken_overlap.add(start[1], inflight[1])
    prove_sat("oauth.broken_overlap_rule_is_caught", broken_overlap)

    broken_wipe = Solver()
    transition_constraints(broken_wipe, allow_fail_wipe=True)
    broken_wipe.add(start[0], fail[1], stored[2] == 0)
    prove_sat("oauth.broken_fail_wipe_rule_is_caught", broken_wipe)


def prove_workflows() -> None:
    planned = [Bool(f"planned_{i}") for i in range(4)]
    allowed = [Bool(f"allowed_{i}") for i in range(4)]
    executed = [Bool(f"executed_{i}") for i in range(4)]

    def add_atomic_preflight(solver: Solver, broken: bool = False) -> None:
        preflight_ok = And(*[Or(Not(planned[i]), allowed[i]) for i in range(4)])
        solver.add(Or(*planned))
        for i in range(4):
            if broken:
                solver.add(Implies(executed[i], planned[i]))
            else:
                solver.add(Implies(executed[i], And(planned[i], preflight_ok)))
            if i > 0:
                solver.add(Implies(executed[i], executed[i - 1]))

    denied = Solver()
    add_atomic_preflight(denied)
    denied.add(planned[2], Not(allowed[2]))
    denied.add(Or(*executed))
    prove_unsat("workflow.denied_step_executes_nothing", denied)

    blocked_first = Solver()
    add_atomic_preflight(blocked_first)
    blocked_first.add(planned[0], Not(allowed[0]), planned[1], allowed[1])
    blocked_first.add(executed[1])
    prove_unsat("workflow.later_step_cannot_run_after_denied_preflight", blocked_first)

    allowed_run = Solver()
    add_atomic_preflight(allowed_run)
    allowed_run.add(planned[0], planned[1], planned[2], Not(planned[3]))
    allowed_run.add(allowed[0], allowed[1], allowed[2])
    allowed_run.add(executed[0], executed[1], executed[2], Not(executed[3]))
    prove_sat("workflow.all_allowed_steps_can_execute", allowed_run)

    broken = Solver()
    add_atomic_preflight(broken, broken=True)
    broken.add(planned[0], planned[1], Not(allowed[1]), executed[0])
    prove_sat("workflow.broken_partial_execute_rule_is_caught", broken)


def prove_quotas_and_audit() -> None:
    global_cap = Int("global_cap")
    client_cap = Int("client_cap")
    client_set = Bool("client_cap_set")
    effective = If(client_set, If(client_cap < global_cap, client_cap, global_cap), global_cap)

    widen = Solver()
    widen.add(global_cap > 0, client_set, client_cap > global_cap, effective > global_cap)
    prove_unsat("quota.client_cannot_exceed_global_cap", widen)

    tighten = Solver()
    tighten.add(global_cap == 20, client_set, client_cap == 3, effective == 3)
    prove_sat("quota.client_can_tighten_cap", tighten)

    omitted = Solver()
    omitted.add(global_cap == 20, Not(client_set), effective == 20)
    prove_sat("quota.omitted_client_cap_uses_global", omitted)

    broken = Solver()
    broken_effective = If(client_set, client_cap, global_cap)
    broken.add(global_cap == 5, client_set, client_cap == 9, broken_effective > global_cap)
    prove_sat("quota.broken_widen_rule_is_caught", broken)

    restricted = Bool("restricted")
    admin = Bool("admin")
    sees_all = And(admin, Not(restricted))
    own_only = Or(restricted, Not(admin))

    leak = Solver()
    leak.add(restricted, sees_all)
    prove_unsat("audit.restricted_cannot_see_all", leak)

    owner = Solver()
    owner.add(admin, Not(restricted), sees_all)
    prove_sat("audit.admin_can_see_all", owner)

    scoped = Solver()
    scoped.add(restricted, own_only)
    prove_sat("audit.restricted_sees_own", scoped)

    broken_audit = Solver()
    broken_sees_all = Or(sees_all, restricted)
    broken_audit.add(restricted, broken_sees_all)
    prove_sat("audit.broken_scope_rule_is_caught", broken_audit)


def prove_v13() -> None:
    symbols = safety_symbols()
    gate = command_allowed(**{key: symbols[key] for key in (
        "blocked",
        "level_read",
        "level_sensitive",
        "global_ro",
        "client_ro_set",
        "client_ro",
        "global_sens",
        "client_sens_set",
        "client_sens",
        "confirm",
    )})
    restricted = Bool("vin_restricted")
    redeem = And(gate, symbols["level_sensitive"], Not(restricted))

    escape = Solver()
    add_safety_domain(escape, symbols)
    escape.add(restricted, redeem)
    prove_unsat("redeem.restricted_client_never_redeems", escape)

    ungated = Solver()
    add_safety_domain(ungated, symbols)
    ungated.add(redeem, Or(effective_read_only(symbols["global_ro"], symbols["client_ro_set"], symbols["client_ro"]),
                           Not(symbols["global_sens"]), Not(symbols["confirm"])))
    prove_unsat("redeem.keeps_sensitive_and_read_only_gates", ungated)

    usable = Solver()
    add_safety_domain(usable, symbols)
    usable.add(Not(restricted), redeem)
    prove_sat("redeem.unrestricted_client_can_redeem", usable)

    present = [Bool(f"vin_present_{i}") for i in range(4)]
    permitted = [Bool(f"vin_permitted_{i}") for i in range(4)]
    every_vin = And(*[Or(Not(present[i]), Not(restricted), permitted[i]) for i in range(4)])
    sent = And(Or(*present), every_vin)

    partial = Solver()
    partial.add(restricted, present[2], Not(permitted[2]), sent)
    prove_unsat("telemetry.one_disallowed_vin_sends_nothing", partial)

    whole = Solver()
    whole.add(restricted, present[0], present[1], permitted[0], permitted[1], sent)
    prove_sat("telemetry.all_allowed_vins_can_send", whole)

    any_vin = And(Or(*present), Or(*[And(present[i], permitted[i]) for i in range(4)]))
    broken_list = Solver()
    broken_list.add(present[0], permitted[0], present[1], Not(permitted[1]), any_vin)
    prove_sat("telemetry.broken_any_vin_rule_is_caught", broken_list)

    flag_set, flag, has_time = Bool("flag_set"), Bool("flag"), Bool("has_time")
    enabled = If(flag_set, flag, has_time)
    time_sent = And(enabled, has_time)

    disabled = Solver()
    disabled.add(flag_set, Not(flag), time_sent)
    prove_unsat("schedule.disabled_time_is_omitted", disabled)

    legacy = Solver()
    legacy.add(Not(flag_set), has_time, Not(time_sent))
    prove_unsat("schedule.supplied_time_is_kept_without_flag", legacy)

    status = Int("status")
    billed = status < 500
    server_error = Solver()
    server_error.add(status >= 500, billed)
    prove_unsat("meter.server_errors_are_not_counted", server_error)

    retry_after, reset = Int("retry_after"), Int("reset")
    delay = If(retry_after > reset, retry_after, reset)
    early = Solver()
    early.add(Or(delay < retry_after, delay < reset))
    prove_unsat("ratelimit.delay_never_shorter_than_either_header", early)


def main() -> int:
    prove_safety()
    prove_auth()
    prove_oauth()
    prove_workflows()
    prove_quotas_and_audit()
    prove_v13()
    print(f"verified {len(PROOFS)} checks")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
