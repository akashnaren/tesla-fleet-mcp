export function tokenScopes(accessToken: string | undefined): string[] | undefined {
  if (!accessToken) {
    return undefined;
  }
  const payloadSegment = accessToken.split(".")[1];
  if (!payloadSegment) {
    return undefined;
  }
  try {
    const payload = JSON.parse(Buffer.from(payloadSegment, "base64url").toString("utf8")) as {
      scp?: unknown;
      scope?: unknown;
    };
    if (Array.isArray(payload.scp)) {
      return payload.scp.filter((item): item is string => typeof item === "string" && item.trim().length > 0);
    }
    if (typeof payload.scope === "string" && payload.scope.trim()) {
      return payload.scope.split(/\s+/).filter(Boolean);
    }
    if (Array.isArray(payload.scope)) {
      return payload.scope.filter((item): item is string => typeof item === "string" && item.trim().length > 0);
    }
  } catch {
    return undefined;
  }
  return undefined;
}

export function tokenHasScope(accessToken: string | undefined, scope: string): boolean | undefined {
  const scopes = tokenScopes(accessToken);
  if (!scopes) {
    return undefined;
  }
  return scopes.includes(scope);
}

export function requiredScopeForPath(path: string): string | undefined {
  if (path.includes("/specs")) {
    return "vehicle_specs";
  }
  if (path.includes("/dx/charging/")) {
    return "vehicle_charging_cmds";
  }
  return undefined;
}
