// READ-385: the store build's replacement for sync-origins.ts (see there): Substack only.
import type { SyncService } from './sync-core';

const none: string[] = [];

export const ORIGINS = {
	substack: ['https://substack.com/*', 'https://*.substack.com/*'],
	instagram: none, youtube: none, medium: none, reddit: none, x: none, threads: none, linkedin: none, tiktok: none,
} as Record<SyncService, string[]>;

export const PERMISSIONS: Partial<Record<SyncService, string[]>> = {};
