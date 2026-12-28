export interface CliFlags {
  readOnly?: boolean;
  defaultVin?: string;
  allowedVins?: string;
  toolsets?: string;
  configPath?: string;
}

const VALUE_FLAGS: Record<string, keyof CliFlags> = {
  "--default-vin": "defaultVin",
  "--default-vehicle": "defaultVin",
  "--allowed-vins": "allowedVins",
  "--toolsets": "toolsets",
  "--config": "configPath",
};

export function parseCliFlags(argv: string[]): { flags: CliFlags; rest: string[] } {
  const flags: CliFlags = {};
  const rest: string[] = [];
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (!arg) {
      continue;
    }
    if (arg === "--read-only") {
      flags.readOnly = true;
      continue;
    }
    const equals = splitEqualsFlag(arg);
    if (equals) {
      const key = VALUE_FLAGS[equals.name];
      if (key && key !== "readOnly") {
        flags[key] = equals.value;
        continue;
      }
    }
    const key = VALUE_FLAGS[arg];
    if (key && key !== "readOnly") {
      flags[key] = argv[index + 1];
      index += 1;
      continue;
    }
    rest.push(arg);
  }
  return { flags, rest };
}

export function applyCliFlags(env: NodeJS.ProcessEnv, flags: CliFlags): NodeJS.ProcessEnv {
  const next = { ...env };
  if (flags.configPath) {
    next.TESLA_CONFIG_PATH = flags.configPath;
  }
  if (flags.readOnly) {
    next.TESLA_READ_ONLY = "1";
  }
  if (flags.defaultVin?.trim()) {
    next.TESLA_DEFAULT_VIN = flags.defaultVin.trim();
    next.TESLA_DEFAULT_VEHICLE = flags.defaultVin.trim();
  }
  if (flags.allowedVins?.trim()) {
    next.TESLA_ALLOWED_VINS = flags.allowedVins.trim();
  }
  if (flags.toolsets?.trim()) {
    next.TESLA_TOOLSETS = flags.toolsets.trim();
  }
  return next;
}

export function readFlag(args: string[], name: string): string | undefined {
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (!arg) {
      continue;
    }
    if (arg === name) {
      return args[index + 1];
    }
    if (arg.startsWith(`${name}=`)) {
      return arg.slice(name.length + 1);
    }
  }
  return undefined;
}

function splitEqualsFlag(arg: string): { name: string; value: string } | undefined {
  const index = arg.indexOf("=");
  if (index <= 0) {
    return undefined;
  }
  return { name: arg.slice(0, index), value: arg.slice(index + 1) };
}
