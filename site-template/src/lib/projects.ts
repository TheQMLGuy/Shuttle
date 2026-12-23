// spool-template 2. Written by Shuttle (from its site-template folder); Shuttle updates this file, so edit the app’s copy.
// Reads every project Shuttle publishes at the repo root:
//   projects/<slug>/project.json, threads/*.md, features.json, versions.json
//   public/projects/<slug>/videos/<version>/*.mp4  (one teaching film per feature)
const metas = import.meta.glob('/projects/*/project.json', { eager: true, import: 'default' }) as Record<string, any>;
const featureFiles = import.meta.glob('/projects/*/features.json', { eager: true, import: 'default' }) as Record<string, any[]>;
const versionFiles = import.meta.glob('/projects/*/versions.json', { eager: true, import: 'default' }) as Record<string, any[]>;
const threadFiles = import.meta.glob('/projects/*/threads/*.md', { eager: true }) as Record<string, any>;

const slugOf = (p: string) => p.split('/')[2];

export interface Source { title: string; url: string }
export interface Feature {
  id: string; title: string; body?: string; status: string; priority?: string;
  source?: Source | null; thread?: string | null; version?: string | null;
  video?: string | null; commit?: string | null; created?: string; shipped?: string;
}
export interface Version {
  version: string; title: string; rationale?: string; features: string[];
  why?: Record<string, string>; status: string; released?: string; tag?: string | null; repo?: string | null;
}
export interface Thread {
  slug: string; id: string; title: string; created?: string; updated?: string; parent?: string;
  sources: Source[]; tags: string[]; Content: any;
}
export interface Project {
  slug: string; name: string; summary?: string; repo?: string; created?: string;
  threads: Thread[]; features: Feature[]; versions: Version[];
}

export function allThreads(): Thread[] {
  return Object.entries(threadFiles).map(([file, mod]) => ({
    slug: slugOf(file),
    id: file.split('/').pop()!.replace(/\.md$/, ''),
    title: mod.frontmatter?.title || 'Untitled thread',
    created: mod.frontmatter?.created,
    updated: mod.frontmatter?.updated,
    parent: mod.frontmatter?.parent || '',
    sources: mod.frontmatter?.sources || [],
    tags: mod.frontmatter?.tags || [],
    Content: mod.Content,
  }));
}

export function allProjects(): Project[] {
  const threads = allThreads();
  return Object.entries(metas)
    .map(([file, meta]) => {
      const slug = slugOf(file);
      return {
        slug,
        name: meta.name || slug,
        summary: meta.summary || '',
        repo: meta.repo || '',
        created: meta.created,
        threads: threads.filter((t) => t.slug === slug).sort((a, b) => (a.created || '').localeCompare(b.created || '')),
        features: featureFiles[`/projects/${slug}/features.json`] || [],
        versions: versionFiles[`/projects/${slug}/versions.json`] || [],
      };
    })
    .sort((a, b) => (b.created || '').localeCompare(a.created || ''));
}

export const STATUS: Record<string, { word: string; state: 'ok' | 'warn' | 'fault' | 'open' }> = {
  idea: { word: 'idea', state: 'open' },
  next: { word: 'next up', state: 'open' },
  building: { word: 'building', state: 'warn' },
  shipped: { word: 'shipped', state: 'ok' },
  dropped: { word: 'dropped', state: 'fault' },
};

export const plural = (n: number, word: string, many = word + 's') => `${n} ${n === 1 ? word : many}`;

export const fmtDate = (d?: string) =>
  d ? new Date(d).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric' }) : '';

export const domainOf = (u?: string) => {
  try { return new URL(u || '').hostname.replace(/^www\./, ''); } catch { return ''; }
};
