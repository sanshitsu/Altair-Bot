#!/usr/bin/env node
"use strict";

const fs = require("node:fs");
const path = require("node:path");

function loadDotEnv(filePath) {
  if (!fs.existsSync(filePath)) return;
  const content = fs.readFileSync(filePath, "utf8");
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const cleanLine = line.startsWith("export ") ? line.slice(7).trim() : line;
    const eqIndex = cleanLine.indexOf("=");
    if (eqIndex <= 0) continue;

    const key = cleanLine.slice(0, eqIndex).trim();
    let value = cleanLine.slice(eqIndex + 1).trim();
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }
    if (!(key in process.env)) {
      process.env[key] = value;
    }
  }
}

function parseArgs(argv) {
  const opts = {
    json: false,
    showEmail: false,
    filter: "",
    out: "",
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--json") opts.json = true;
    else if (arg === "--show-email") opts.showEmail = true;
    else if (arg === "--filter" && argv[i + 1]) {
      opts.filter = String(argv[++i]).trim().toLowerCase();
    } else if (arg.startsWith("--filter=")) {
      opts.filter = arg.slice(9).trim().toLowerCase();
    } else if (arg === "--out" && argv[i + 1]) {
      opts.out = String(argv[++i]).trim();
    } else if (arg.startsWith("--out=")) {
      opts.out = arg.slice(6).trim();
    }
  }
  return opts;
}

function sanitize(text, secret) {
  const str = String(text ?? "");
  if (!secret) return str;
  return str.split(secret).join("[REDACTED]");
}

function normalizeApiBase(rawUrl, apiPrefix) {
  const clean = String(rawUrl || "").trim().replace(/\/+$/, "");
  const withoutApi = clean.replace(/\/api(\/v\d+)?$/i, "");
  const prefix = `/${String(apiPrefix || "/api/v1").trim().replace(/^\/+|\/+$/g, "")}`;
  return `${withoutApi}${prefix}`;
}

async function fetchJson(url, headers, secret, timeoutMs = 15000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const safePath = new URL(url).pathname;

  try {
    const res = await fetch(url, {
      method: "GET",
      headers,
      signal: controller.signal,
    });
    const rawBody = await res.text();
    if (!res.ok) {
      const snippet = sanitize(
        rawBody.slice(0, 200).replace(/\s+/g, " ").trim(),
        secret
      );
      throw new Error(
        `HTTP ${res.status} pada ${safePath}${snippet ? ` — ${snippet}` : ""}`
      );
    }
    return rawBody ? JSON.parse(rawBody) : null;
  } catch (err) {
    if (err && err.name === "AbortError") {
      throw new Error(`Request timeout (${timeoutMs} ms) pada ${safePath}`);
    }
    throw new Error(sanitize(err?.message || "Gagal memanggil API Plane", secret));
  } finally {
    clearTimeout(timer);
  }
}

async function fetchAllPages(baseUrl, headers, secret, maxPages = 20) {
  const items = [];
  const seenCursors = new Set();
  let cursor = "";

  for (let page = 0; page < maxPages; page += 1) {
    const pageUrl = new URL(baseUrl);
    if (cursor) pageUrl.searchParams.set("cursor", cursor);

    const data = await fetchJson(pageUrl.toString(), headers, secret);
    if (Array.isArray(data)) {
      items.push(...data);
      break;
    }
    if (data && Array.isArray(data.results)) {
      items.push(...data.results);
      if (
        data.next_page_results &&
        data.next_cursor &&
        !seenCursors.has(data.next_cursor)
      ) {
        seenCursors.add(data.next_cursor);
        cursor = String(data.next_cursor);
        continue;
      }
      break;
    }
    break;
  }

  return items;
}

function normalizeProject(entry) {
  return {
    id: String(entry?.id ?? "").trim(),
    identifier: String(entry?.identifier ?? "").trim(),
    name: String(entry?.name ?? "(tanpa nama)").trim(),
  };
}

function normalizeMember(entry) {
  const nested =
    entry && typeof entry.member === "object" && entry.member !== null
      ? entry.member
      : null;

  const memberStr = typeof entry?.member === "string" ? entry.member.trim() : "";
  const userUuid = String(
    nested?.id || memberStr || entry?.user_id || entry?.id || ""
  ).trim();

  const recordId =
    entry?.id && String(entry.id).trim() !== userUuid
      ? String(entry.id).trim()
      : "";

  const fullName = [
    nested?.first_name || entry?.first_name || "",
    nested?.last_name || entry?.last_name || "",
  ]
    .filter(Boolean)
    .join(" ")
    .trim();

  const displayName = String(
    nested?.display_name || entry?.display_name || fullName || "(tanpa nama)"
  ).trim();

  const email = String(nested?.email || entry?.email || "").trim();
  const planeRole = entry?.role ?? nested?.role ?? "";

  return {
    plane_user_id: userUuid,
    membership_record_id: recordId || undefined,
    name: fullName || displayName,
    display_name: displayName,
    email,
    plane_role: planeRole,
  };
}

function matchesFilter(textParts, filter) {
  if (!filter) return true;
  return textParts.join(" ").toLowerCase().includes(filter);
}

function makeKeySlug(value, fallbackIndex) {
  const slug = String(value || "")
    .toUpperCase()
    .replace(/[^A-Z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "");
  return `GANTI_DISCORD_ID_${slug || fallbackIndex}`;
}

function buildTemplate(projects, members, includeEmail) {
  const membersMap = {};
  members.forEach((m, idx) => {
    const key = makeKeySlug(m.display_name || m.name, idx + 1);
    const entry = {
      name: m.name,
      handle: m.display_name,
      role: "member",
      plane_user_id: m.plane_user_id,
    };
    if (includeEmail && m.email) entry.email = m.email;
    if (m.membership_record_id) {
      entry._note_membership_record_id = m.membership_record_id;
    }
    membersMap[key] = entry;
  });

  return {
    allowed_project_ids: projects.map((p) => p.id).filter(Boolean),
    _projects_reference: projects,
    members: membersMap,
  };
}

async function main() {
  if (typeof fetch !== "function") {
    throw new Error("Node.js 18+ diperlukan agar fitur fetch bawaan tersedia.");
  }

  loadDotEnv(path.join(process.cwd(), ".env"));
  const opts = parseArgs(process.argv.slice(2));

  const rawBaseUrl = process.env.PLANE_BASE_URL || "https://api.plane.so";
  const apiPrefix = process.env.PLANE_API_PREFIX || "/api/v1";
  const workspaceSlug = (
    process.env.PLANE_WORKSPACE_SLUG ||
    process.env.PLANE_WORKSPACE ||
    ""
  ).trim();
  const apiKey = (
    process.env.PLANE_API_KEY ||
    process.env.PLANE_API_TOKEN ||
    process.env.PLANE_TOKEN ||
    ""
  ).trim();
  const authMode = (process.env.PLANE_AUTH_MODE || "x-api-key")
    .trim()
    .toLowerCase();

  if (!workspaceSlug || !apiKey) {
    throw new Error(
      "Env var belum lengkap. Isi PLANE_WORKSPACE_SLUG dan PLANE_API_KEY di .env (token tidak perlu ditulis di argumen CLI)."
    );
  }

  const apiBase = normalizeApiBase(rawBaseUrl, apiPrefix);
  const encodedSlug = encodeURIComponent(workspaceSlug);

  // Gunakan X-API-Key sebagai default API Plane; set PLANE_AUTH_MODE=bearer bila server memintanya.
  const headers = { Accept: "application/json" };
  if (authMode === "bearer") {
    headers.Authorization = `Bearer ${apiKey}`;
  } else {
    headers["X-API-Key"] = apiKey;
  }

  const projectsUrl = `${apiBase}/workspaces/${encodedSlug}/projects/`;
  const membersUrl = `${apiBase}/workspaces/${encodedSlug}/members/`;

  console.error(
    `Mengambil daftar project & member dari workspace "${workspaceSlug}"...`
  );
  const [rawProjects, rawMembers] = await Promise.all([
    fetchAllPages(projectsUrl, headers, apiKey),
    fetchAllPages(membersUrl, headers, apiKey),
  ]);

  const projects = rawProjects
    .map(normalizeProject)
    .filter((p) => p.id && matchesFilter([p.id, p.identifier, p.name], opts.filter));

  const members = rawMembers
    .map(normalizeMember)
    .filter(
      (m) =>
        m.plane_user_id &&
        matchesFilter([m.plane_user_id, m.name, m.display_name, m.email], opts.filter)
    );

  const template = buildTemplate(projects, members, opts.showEmail);
  const jsonOutput = sanitize(JSON.stringify(template, null, 2), apiKey);

  if (opts.out) {
    const resolvedOut = path.resolve(process.cwd(), opts.out);
    const outName = path.basename(resolvedOut).toLowerCase();
    if (outName === ".env" || outName.startsWith(".env.")) {
      throw new Error("Menolak menulis output ke file .env.");
    }
    fs.writeFileSync(resolvedOut, `${jsonOutput}\n`, "utf8");
    console.error(`Hasil disimpan ke: ${resolvedOut}`);
  }

  if (opts.json) {
    console.log(jsonOutput);
    return;
  }

  console.log(`\n=== PROJECTS (${projects.length}) ===`);
  if (projects.length === 0) {
    console.log("(tidak ada project yang cocok)");
  } else {
    console.table(projects);
  }

  console.log(`\n=== MEMBERS (${members.length}) ===`);
  if (members.length === 0) {
    console.log("(tidak ada member yang cocok)");
  } else {
    console.table(
      members.map((m) => {
        const row = {
          name: m.name,
          display_name: m.display_name,
          plane_user_id: m.plane_user_id,
          plane_role: m.plane_role,
        };
        if (opts.showEmail) row.email = m.email;
        if (m.membership_record_id) {
          row.membership_record_id = m.membership_record_id;
        }
        return row;
      })
    );
  }

  console.error(
    "\nCatatan: Ganti key GANTI_DISCORD_ID_* dengan Discord User ID numerik asli, sisakan hanya project tim di allowed_project_ids, dan ubah role team lead ke \"lead\" secara manual."
  );
}

if (require.main === module) {
  main().catch((err) => {
    const secret = (
      process.env.PLANE_API_KEY ||
      process.env.PLANE_API_TOKEN ||
      process.env.PLANE_TOKEN ||
      ""
    ).trim();
    console.error(
      `[ERROR] ${sanitize(err?.message || "Terjadi kesalahan.", secret)}`
    );
    process.exit(1);
  });
}

module.exports = {
  loadDotEnv,
  parseArgs,
  sanitize,
  normalizeApiBase,
  normalizeProject,
  normalizeMember,
  buildTemplate,
};
