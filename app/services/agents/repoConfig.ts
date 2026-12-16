// A repository opts in to more with a `.github/webbot.yml` on its default
// branch:
//
//   reviews:
//     menu: true       # post the review menu on new pull requests (default)
//     auto: thorough   # start this preset on new pull requests (default off)
//
// Only this small subset of YAML is read: one level of nesting, and plain
// `key: value` lines with optional comments.
export interface RepoConfig {
  menu: boolean;
  auto?: string;
}

export const REPO_CONFIG_PATH = ".github/webbot.yml";

export function parseRepoConfig(text: string | null): RepoConfig {
  const config: RepoConfig = { menu: true };
  if (!text) {
    return config;
  }

  let section = "";
  for (const raw of text.split("\n")) {
    const line = raw.replace(/\s+#.*$/, "").replace(/^#.*$/, "");
    if (!line.trim()) {
      continue;
    }
    const match = /^(\s*)([A-Za-z_-]+):\s*(.*?)\s*$/.exec(line);
    if (!match) {
      continue;
    }
    const [, indent, key, value] = match;
    if (!indent) {
      section = key!;
      continue;
    }
    if (section !== "reviews") {
      continue;
    }
    const clean = value!.replace(/^["']|["']$/g, "");
    if (key === "menu") {
      config.menu = !["false", "no", "off"].includes(clean.toLowerCase());
    } else if (key === "auto") {
      config.auto = ["false", "no", "off", ""].includes(clean.toLowerCase())
        ? undefined
        : clean.toLowerCase();
    }
  }
  return config;
}
