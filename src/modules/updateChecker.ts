import { config, repository, version } from "../../package.json";

export function normalizeVersion(raw: string): string {
  return String(raw ?? "")
    .trim()
    .replace(/^[vV]/, "")
    .trim();
}

export interface ParsedVersion {
  nums: string[];
  pre: string[] | null;
  build: string[] | null;
}

export function parseVersion(raw: string): ParsedVersion | null {
  let value = normalizeVersion(raw);
  if (!value) return null;
  let build: string[] | null = null;
  const plus = value.indexOf("+");
  if (plus >= 0) {
    const metadata = value.slice(plus + 1);
    if (!metadata || !/^[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*$/.test(metadata))
      return null;
    build = metadata.split(".");
    value = value.slice(0, plus);
  }
  let pre: string[] | null = null;
  const dash = value.indexOf("-");
  if (dash >= 0) {
    const prerelease = value.slice(dash + 1);
    if (!prerelease || !/^[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*$/.test(prerelease))
      return null;
    pre = prerelease.split(".");
    if (
      pre.some(
        (part) => /^\d+$/.test(part) && part.length > 1 && part.startsWith("0"),
      )
    )
      return null;
    value = value.slice(0, dash);
  }
  if (!/^\d+(?:\.\d+)*$/.test(value)) return null;
  const nums = value.split(".");
  return { nums, pre, build };
}

export function isValidVersion(raw: string): boolean {
  return parseVersion(raw) !== null;
}

export function compareVersions(a: string, b: string): number {
  const left = parseVersion(a);
  const right = parseVersion(b);
  if (!left || !right) return 0;
  const length = Math.max(left.nums.length, right.nums.length);
  for (let i = 0; i < length; i++) {
    const x = BigInt(left.nums[i] ?? "0");
    const y = BigInt(right.nums[i] ?? "0");
    if (x !== y) return x < y ? -1 : 1;
  }
  if (left.pre === null) return right.pre === null ? 0 : 1;
  if (right.pre === null) return -1;
  for (let i = 0; i < Math.max(left.pre.length, right.pre.length); i++) {
    const x = left.pre[i];
    const y = right.pre[i];
    if (x === undefined) return -1;
    if (y === undefined) return 1;
    if (x === y) continue;
    const xn = /^\d+$/.test(x);
    const yn = /^\d+$/.test(y);
    if (xn && yn) {
      const xValue = BigInt(x);
      const yValue = BigInt(y);
      return xValue < yValue ? -1 : 1;
    }
    if (xn !== yn) return xn ? -1 : 1;
    return x < y ? -1 : 1;
  }
  return 0;
}

export function getPluginRepoLinks() {
  const raw = repository?.url || "https://github.com/Twchiw/zotero-aiuto";
  const repoUrl = raw
    .replace(/^git\+/, "")
    .replace(/\.git$/, "")
    .replace(/\/$/, "");
  const match = repoUrl.match(/^https:\/\/github\.com\/([^/]+)\/([^/]+)$/i);
  const owner = match?.[1] || "Twchiw";
  const repo = match?.[2] || "zotero-aiuto";
  return {
    repoUrl,
    displayRepoPath: `github.com/${owner}/${repo}`,
    licenseUrl: `${repoUrl}/blob/main/LICENSE`,
    releasesUrl: `${repoUrl}/releases`,
    owner,
    repo,
  };
}

export function sanitizeReleaseUrl(
  rawUrl: unknown,
  links: ReturnType<typeof getPluginRepoLinks>,
  latestVersion?: string,
): string {
  const fallback = isValidVersion(latestVersion || "")
    ? `${links.repoUrl}/releases/tag/v${normalizeVersion(latestVersion!)}`
    : links.releasesUrl;
  if (typeof rawUrl !== "string" || !rawUrl) return fallback;
  try {
    const trimmed = rawUrl.trim();
    const rawBeforeQuery = trimmed.split(/[?#]/, 1)[0];
    if (rawBeforeQuery.includes("\\")) return fallback;
    const rawOriginMatch = rawBeforeQuery.match(
      /^https:\/\/github\.com(\/.*)$/i,
    );
    if (!rawOriginMatch) return fallback;
    const rawSegments = rawOriginMatch[1].split("/");
    for (const part of rawSegments) {
      const decoded = decodeURIComponent(part);
      if (
        part === "." ||
        part === ".." ||
        decoded === "." ||
        decoded === ".." ||
        decoded.includes("/") ||
        decoded.includes("\\")
      ) {
        return fallback;
      }
    }

    const url = new URL(trimmed);
    const [owner, repo, section] = url.pathname.split("/").slice(1);
    if (
      url.origin.toLowerCase() === "https://github.com" &&
      !url.username &&
      !url.password &&
      owner?.toLowerCase() === links.owner.toLowerCase() &&
      repo?.toLowerCase() === links.repo.toLowerCase() &&
      section?.toLowerCase() === "releases"
    )
      return url.toString();
  } catch {
    // Use the validated repository fallback for malformed or unsafe input.
  }
  return fallback;
}

export function parseGithubLatestRelease(
  payload: unknown,
  fallbackReleasesUrl: string,
  links = getPluginRepoLinks(),
) {
  if (!payload || typeof payload !== "object")
    throw new Error("github_release_invalid");
  const item = payload as Record<string, unknown>;
  if (item.draft === true || item.prerelease === true)
    throw new Error("github_release_unavailable");
  const tag = typeof item.tag_name === "string" ? item.tag_name : "";
  if (!isValidVersion(tag)) return null;
  const latestVersion = normalizeVersion(tag);
  return {
    latestVersion,
    releaseUrl:
      sanitizeReleaseUrl(item.html_url, links, latestVersion) ||
      fallbackReleasesUrl,
  };
}

export function parseUpdateManifestLatestRelease(
  payload: unknown,
  addonId: string,
  repoUrl: string,
) {
  const addons =
    payload && typeof payload === "object" ? (payload as any).addons : null;
  const updates =
    addons && typeof addons === "object" ? addons[addonId]?.updates : null;
  if (!Array.isArray(updates)) throw new Error("update_manifest_missing_addon");
  const candidates = updates.filter((item) => {
    if (!item || typeof item.version !== "string" || !item.update_link)
      return false;
    return parseVersion(item.version)?.pre === null;
  });
  candidates.sort((a, b) => compareVersions(b.version, a.version));
  if (!candidates.length) return null;
  const latestVersion = normalizeVersion(candidates[0].version);
  return {
    latestVersion,
    releaseUrl: sanitizeReleaseUrl(
      `${repoUrl}/releases/tag/v${latestVersion}`,
      getPluginRepoLinks(),
      latestVersion,
    ),
  };
}

export function getInstalledAddonVersion(): string {
  const runtime = typeof _globalThis === "undefined" ? undefined : _globalThis;
  const candidates = [
    runtime?.addon?.data?.version,
    runtime?.addonVersion,
    version,
  ];
  return String(
    candidates.find(
      (candidate) => typeof candidate === "string" && candidate.trim(),
    ) || version,
  ).trim();
}

export async function defaultFetchJson(
  url: string,
  options: {
    headers?: Record<string, string>;
    signal?: AbortSignal;
    timeoutMs: number;
  },
): Promise<unknown> {
  if (options.signal?.aborted)
    throw new DOMException("The operation was aborted", "AbortError");
  if (typeof Zotero !== "undefined" && Zotero.HTTP?.request) {
    let canceller: (() => void) | undefined;
    let rejectAbort: ((reason: DOMException) => void) | undefined;
    const aborted = new Promise<never>((_, reject) => {
      rejectAbort = reject;
    });
    const abort = () => {
      canceller?.();
      rejectAbort?.(
        new DOMException("The operation was aborted", "AbortError"),
      );
    };
    const abortListener = abort;
    options.signal?.addEventListener("abort", abortListener, { once: true });
    try {
      const request = Zotero.HTTP.request("GET", url, {
        headers: options.headers,
        responseType: "text",
        timeout: options.timeoutMs,
        errorDelayMax: 0,
        cancellerReceiver: (received: () => void) => {
          canceller = received;
          if (options.signal?.aborted) received();
        },
      } as any);
      const response = await Promise.race([request, aborted]);
      const text =
        typeof response === "string"
          ? response
          : (response?.responseText ?? response?.response ?? "");
      return JSON.parse(text);
    } finally {
      if (abortListener)
        options.signal?.removeEventListener("abort", abortListener);
    }
  }
  if (typeof fetch !== "function") throw new Error("http_client_unavailable");
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), options.timeoutMs);
  const abort = () => controller.abort();
  options.signal?.addEventListener("abort", abort, { once: true });
  try {
    const response = await fetch(url, {
      headers: options.headers,
      signal: controller.signal,
    });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    return await response.json();
  } finally {
    clearTimeout(timer);
    options.signal?.removeEventListener("abort", abort);
  }
}

export async function checkForPluginUpdate(
  options: {
    currentVersion?: string;
    signal?: AbortSignal;
    fetchJson?: (
      url: string,
      options: {
        headers?: Record<string, string>;
        signal?: AbortSignal;
        timeoutMs: number;
      },
    ) => Promise<unknown>;
    timeoutMs?: number;
  } = {},
) {
  const links = getPluginRepoLinks();
  const rawCurrentVersion =
    options.currentVersion !== undefined
      ? options.currentVersion
      : getInstalledAddonVersion();
  if (!isValidVersion(rawCurrentVersion)) {
    throw new Error(`invalid_current_version: ${String(rawCurrentVersion)}`);
  }
  const currentVersion = normalizeVersion(rawCurrentVersion);
  const fetchJson = options.fetchJson || defaultFetchJson;
  const timeoutMs = options.timeoutMs ?? 10000;
  if (options.signal?.aborted)
    throw new DOMException("The operation was aborted", "AbortError");
  let latest: { latestVersion: string; releaseUrl: string };
  try {
    const payload = await fetchJson(
      `https://api.github.com/repos/${links.owner}/${links.repo}/releases/latest`,
      {
        headers: { Accept: "application/vnd.github+json" },
        signal: options.signal,
        timeoutMs,
      },
    );
    latest = parseGithubLatestRelease(
      payload,
      links.releasesUrl,
      links,
    ) as typeof latest;
    if (!latest) throw new Error("github_release_missing_valid_version");
  } catch (error) {
    if (options.signal?.aborted || (error as any)?.name === "AbortError")
      throw error;
    try {
      const manifest = await fetchJson(
        `https://github.com/${links.owner}/${links.repo}/releases/download/release/update.json`,
        { signal: options.signal, timeoutMs },
      );
      latest = parseUpdateManifestLatestRelease(
        manifest,
        config.addonID,
        links.repoUrl,
      ) as typeof latest;
    } catch (fallbackError) {
      if (
        options.signal?.aborted ||
        (fallbackError as any)?.name === "AbortError"
      )
        throw fallbackError;
      throw new Error(
        `GitHub Releases API failed: ${String((error as Error)?.message || error)}; update manifest failed: ${String((fallbackError as Error)?.message || fallbackError)}`,
        { cause: fallbackError },
      );
    }
  }
  if (!latest) throw new Error("update_sources_missing_valid_release");
  return {
    status:
      compareVersions(latest.latestVersion, currentVersion) > 0
        ? ("update-available" as const)
        : ("up-to-date" as const),
    currentVersion,
    latestVersion: latest.latestVersion,
    releaseUrl: latest.releaseUrl,
  };
}
