// Cache task Plane terisolasi: tasksByUser[discord_id][plane_issue_id], ditulis atomik.
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { config } from '../config.js';
import { extractIssueId, reconcileMemberBucket, routeIssueEvent, slimIssue } from './planeFilter.js';

export class PlaneTaskCache {
  constructor({ filePath = path.join(config.dataDir, 'plane-tasks.json') } = {}) {
    this.filePath = filePath;
    this.tasksByUser = this.#load();
  }

  #load() {
    try {
      const raw = JSON.parse(fs.readFileSync(this.filePath, 'utf8'));
      return raw?.tasksByUser && typeof raw.tasksByUser === 'object' ? raw.tasksByUser : {};
    } catch {
      return {}; // Cache dapat dibangun ulang sepenuhnya dari Plane.
    }
  }

  #save() {
    fs.mkdirSync(path.dirname(this.filePath), { recursive: true });
    const tempPath = `${this.filePath}.${process.pid}.${randomUUID()}.tmp`;
    try {
      fs.writeFileSync(tempPath, `${JSON.stringify({ version: 1, tasksByUser: this.tasksByUser }, null, 2)}\n`, 'utf8');
      fs.renameSync(tempPath, this.filePath);
    } catch (error) {
      fs.rmSync(tempPath, { force: true });
      throw error;
    }
  }

  getBucket(discordId) {
    return this.tasksByUser[discordId] ?? {};
  }

  /** Rekonsiliasi hasil polling penuh untuk satu member. */
  reconcile(discordId, issues, memberConfig, allowedProjectIds) {
    const result = reconcileMemberBucket(
      issues.map(slimIssue),
      this.getBucket(discordId),
      memberConfig,
      allowedProjectIds
    );
    this.tasksByUser[discordId] = result.nextBucket;
    this.#save();
    return result;
  }

  /** Menerapkan satu event webhook Plane ke seluruh member terdampak. */
  applyEvent(payload, membersConfig) {
    const routes = routeIssueEvent(payload, membersConfig, this.tasksByUser);
    const data = payload?.data ?? payload;
    for (const { discordId, action, issueId } of routes) {
      if (!issueId) continue;
      const bucket = { ...this.getBucket(discordId) };
      if (action === 'remove') {
        delete bucket[issueId];
      } else {
        bucket[issueId] = {
          ...(bucket[issueId] || {}),
          ...slimIssue(data),
          plane_issue_id: extractIssueId(data),
          source: 'plane',
        };
      }
      this.tasksByUser[discordId] = bucket;
    }
    if (routes.length > 0) this.#save();
    return routes;
  }
}

let sharedCache = null;

export function getPlaneTaskCache() {
  sharedCache ??= new PlaneTaskCache();
  return sharedCache;
}
