import { posix } from "node:path";

/**
 * Minimal, safe glob → RegExp for path matching in policy rules.
 * Supports `**` (any depth, incl. across `/`), `*` (within a segment), and a `**​/`
 * prefix that matches zero or more leading directories. All other regex metacharacters
 * are escaped, so patterns are literal outside the wildcards.
 */
export function globToRegExp(glob: string): RegExp {
  let re = "";
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i]!;
    if (c === "*") {
      if (glob[i + 1] === "*") {
        // `**/` → optional leading dirs; bare `**` → anything incl. `/`
        if (glob[i + 2] === "/") {
          re += "(?:.*/)?";
          i += 2;
        } else {
          re += ".*";
          i += 1;
        }
      } else {
        re += "[^/]*";
      }
    } else if ("\\^$.|?+()[]{}".includes(c)) {
      re += "\\" + c;
    } else {
      re += c;
    }
  }
  return new RegExp(`^${re}$`);
}

export function globMatch(glob: string, value: string): boolean {
  return globToRegExp(glob).test(value);
}

/**
 * The spelling a path argument resolves to: `./`, `..`, duplicate slashes and a trailing `/` or
 * `/.` collapsed the way the sandbox's `path.resolve` collapses them. Policy must judge the same
 * object the tool acts on — `SOUL.md/` and `x/../SOUL.md` both name `SOUL.md`.
 */
export function canonicalPath(p: string): string {
  let n = posix.normalize(p);
  while (n.length > 1 && n.endsWith("/")) n = n.slice(0, -1);
  return n;
}

/** Glob match for a path argument: matches the raw OR the canonical spelling, never weaker than raw. */
export function pathGlobMatch(glob: string, path: string): boolean {
  return globMatch(glob, path) || globMatch(glob, canonicalPath(path));
}
