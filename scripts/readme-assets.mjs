const PUBLIC_ICONS_PREFIX = "packages/web/public/icons/";
const STAGED_ICONS_PREFIX = "web/icons/";

/**
 * Extracts `owner/repo` from a GitHub HTTPS or SSH git remote URL.
 */
export function parseGitHubRepoSlug(remoteUrl) {
  if (typeof remoteUrl !== "string") return null;
  const trimmed = remoteUrl.trim();
  if (!trimmed) return null;

  const sshMatch = trimmed.match(
    /^(?:ssh:\/\/)?git@github\.com[:/]([^/\s]+\/[^/\s]+?)(?:\.git)?$/i,
  );
  if (sshMatch?.[1]) return sshMatch[1];

  const httpsMatch = trimmed.match(/^https?:\/\/github\.com\/([^/\s]+\/[^/\s]+?)(?:\.git)?\/?$/i);
  if (httpsMatch?.[1]) return httpsMatch[1];

  return null;
}

function normalizeRelativeAssetPath(rawPath) {
  return rawPath.replace(/^\.\//, "");
}

function isExternalOrAbsoluteUrl(value) {
  return /^(?:https?:\/\/|data:|\/\/|#|\/)/i.test(value);
}

/**
 * Chooses how `dist-pkg/README.md` image assets should be resolved during `pnpm pack:npm`:
 * 1. Explicit `VAEL_README_ASSET_BASE_URL` -> rewrite relative image paths against that base URL.
 * 2. Default public npm package with a GitHub `origin` remote and default icons -> rewrite against
 *    `https://raw.githubusercontent.com/<owner>/<repo>/<ref>` so npmjs.com renders images cleanly.
 * 3. Private registries, custom branded `iconsDir`, or non-GitHub checkouts -> keep relative paths
 *    self-contained inside the staged package (`web/icons/*` + `docs/assets/*`).
 */
export function resolveReadmeAssetPlan({
  brand,
  publishRegistry = null,
  env = {},
  originUrl = null,
  hasDocsAssets = false,
}) {
  const explicitBase = (env.VAEL_README_ASSET_BASE_URL || "").trim().replace(/\/+$/, "");
  if (explicitBase) {
    return {
      mode: "base-url",
      baseUrl: explicitBase,
      includeDocsAssets: false,
    };
  }

  const hasCustomIcons = Boolean(brand?.iconsDir);
  const githubSlug = parseGitHubRepoSlug(originUrl);
  if (!publishRegistry && !hasCustomIcons && githubSlug) {
    const ref = (env.VAEL_README_ASSET_REF || "").trim() || "main";
    return {
      mode: "github-raw",
      baseUrl: `https://raw.githubusercontent.com/${githubSlug}/${ref}`,
      includeDocsAssets: false,
    };
  }

  return {
    mode: "staged-local",
    baseUrl: null,
    includeDocsAssets: Boolean(hasDocsAssets),
  };
}

function rewriteSingleAssetUrl(rawUrl, plan) {
  const trimmed = rawUrl.trim();
  if (!trimmed || isExternalOrAbsoluteUrl(trimmed)) return rawUrl;

  const clean = normalizeRelativeAssetPath(trimmed);
  if (plan.baseUrl) {
    return `${plan.baseUrl}/${clean}`;
  }
  if (clean.startsWith(PUBLIC_ICONS_PREFIX)) {
    return `${STAGED_ICONS_PREFIX}${clean.slice(PUBLIC_ICONS_PREFIX.length)}`;
  }
  return clean;
}

function rewriteSrcsetValue(rawSrcset, plan) {
  return rawSrcset
    .split(",")
    .map((entry) => {
      const trimmed = entry.trim();
      if (!trimmed) return entry;
      const parts = trimmed.split(/\s+/);
      const url = parts[0] ?? "";
      const descriptor = parts.slice(1).join(" ");
      const rewritten = rewriteSingleAssetUrl(url, plan);
      return descriptor ? `${rewritten} ${descriptor}` : rewritten;
    })
    .join(", ");
}

/**
 * Rewrites relative image URLs inside `README.md` (`<img src>`, `<source srcset>`, and
 * Markdown `![alt](path)`) according to the resolved packaging plan.
 */
export function rewriteReadmeAssets(markdown, plan) {
  let next = markdown.replace(
    /(<(?:img|source)\b[^>]*?\bsrc=")([^"]+)(")/gi,
    (_match, prefix, url, suffix) => `${prefix}${rewriteSingleAssetUrl(url, plan)}${suffix}`,
  );

  next = next.replace(
    /(<(?:img|source)\b[^>]*?\bsrcset=")([^"]+)(")/gi,
    (_match, prefix, srcset, suffix) => `${prefix}${rewriteSrcsetValue(srcset, plan)}${suffix}`,
  );

  next = next.replace(
    /(!\[[^\]]*\]\()([^)\s]+)([^)]*\))/g,
    (_match, prefix, url, suffix) => `${prefix}${rewriteSingleAssetUrl(url, plan)}${suffix}`,
  );

  return next;
}
