#!/usr/bin/env node
/**
 * FuseBase Guide Scraper
 *
 * Scrapes all FuseBase guide pages, converts to markdown, and stores
 * in an organized folder structure. Subsequent runs detect changes
 * via SHA-256 hashing and only update modified content.
 *
 * Usage: npx tsx scripts/scrape-guides.ts [--force] [--sync-nlm <notebook-id>]
 *   --force              Re-scrape all pages regardless of hash
 *   --sync-nlm <id>      Add guide URLs as sources to the specified NotebookLM notebook
 */

import { execFileSync } from 'node:child_process';
import { mkdir, readFile, lstat } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { guideFlags, guideHelp, guideHash, downloadArticle } from './guide-download.js';
import { publicErrorMessage } from './error-redaction.js';
import { atomicWrite } from './runtime-data.js';
import * as cheerio from 'cheerio';
import TurndownService from 'turndown';
import { guidesDir } from './guide-loader.js';
import { parseGuideUrl } from './guide-url.js';

// ---------------------------------------------------------------------------
// Config
// ---------------------------------------------------------------------------

const OUTPUT_DIR = guidesDir();
const META_FILE = join(OUTPUT_DIR, '.scrape-meta.json');
const INDEX_FILE = join(OUTPUT_DIR, 'index.md');

const CONCURRENCY = 5;
const DELAY_MS = 300; // polite delay between batches
const MAX_RETRIES = 3;
const NLM_RATE_LIMIT_MS = 2000; // 2s between NLM source adds

/** Category pages to discover guide links from */
const CATEGORY_URLS = [
    'https://thefusebase.com/guides/',
    'https://thefusebase.com/guides/getting-started/',
    'https://thefusebase.com/guides/basics/',
    'https://thefusebase.com/guides/client-portal/',
    'https://thefusebase.com/guides/organization/',
    'https://thefusebase.com/guides/fusebase-ai/',
    'https://thefusebase.com/guides/branding/',
    'https://thefusebase.com/guides/settings/',
    'https://thefusebase.com/guides/embedding-sharing/',
    'https://thefusebase.com/guides/screenshot/',
    'https://thefusebase.com/guides/table-database/',
    'https://thefusebase.com/guides/dashboard-crm/',
    'https://thefusebase.com/guides/page-editor/',
    'https://thefusebase.com/guides/automations-and-integrations/',
    'https://thefusebase.com/guides/web-clipper/',
    'https://thefusebase.com/guides/android-ios/',
    'https://thefusebase.com/guides/import-fusebase/',
    'https://thefusebase.com/guides/personal-use/',
    'https://thefusebase.com/guides/fusebase-vibe-code/',
    'https://thefusebase.com/guides/fusebase-work/',
    'https://thefusebase.com/guides/fusebase-sites/',
];

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

interface GuideMeta {
    hash: string;
    lastUpdated: string;
    filePath: string;
    title: string;
    section: string;
}

interface ScrapeMeta {
    lastRun: string;
    guides: Record<string, GuideMeta>;
    nlmSyncedUrls?: string[];   // URLs already added to NLM
    nlmNotebookId?: string;     // Persisted notebook ID for auto-sync
}

interface GuideLink {
    url: string;
    section: string;
    slug: string;
}

// ---------------------------------------------------------------------------
// Turndown setup
// ---------------------------------------------------------------------------

function createTurndown(): TurndownService {
    const td = new TurndownService({
        headingStyle: 'atx',
        codeBlockStyle: 'fenced',
        bulletListMarker: '-',
        emDelimiter: '*',
        strongDelimiter: '**',
    });

    // Keep iframes as HTML (embedded content)
    td.addRule('iframe', {
        filter: 'iframe',
        replacement(_content, node) {
            const el = node as unknown as HTMLIFrameElement;
            const src = el.getAttribute('src') || '';
            return src ? `\n\n[Embedded content](${src})\n\n` : '';
        },
    });

    // Convert figure/figcaption
    td.addRule('figure', {
        filter: 'figure',
        replacement(content) {
            return `\n\n${content.trim()}\n\n`;
        },
    });

    // Better image handling — preserve alt text and src
    td.addRule('img', {
        filter: 'img',
        replacement(_content, node) {
            const el = node as unknown as HTMLImageElement;
            const src = el.getAttribute('src') || el.getAttribute('data-src') || '';
            const alt = el.getAttribute('alt') || '';
            if (!src) return '';
            return `![${alt}](${src})`;
        },
    });

    return td;
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function notebookError(error: unknown): string {
    if (typeof error === 'object' && error && 'stderr' in error && error.stderr) {
        return publicErrorMessage(error.stderr.toString());
    }
    return publicErrorMessage(error);
}

async function sleep(ms: number): Promise<void> {
    return new Promise((r) => setTimeout(r, ms));
}

async function fetchWithRetry(url: string, retries = MAX_RETRIES): Promise<string> {
    for (let attempt = 1; attempt <= retries; attempt++) {
        try {
            return await downloadArticle(url);
        } catch (err) {
            if (attempt === retries) throw err;
            const delay = 1000 * Math.pow(2, attempt - 1);
            console.warn(`  ⚠ Attempt ${attempt}/${retries} failed for ${url}, retrying in ${delay}ms...`);
            await sleep(delay);
        }
    }
    throw new Error('unreachable');
}

async function loadMeta(): Promise<ScrapeMeta> {
    if (existsSync(META_FILE)) {
        const raw = await readFile(META_FILE, 'utf-8');
        return JSON.parse(raw);
    }
    return { lastRun: '', guides: {} };
}

async function saveMeta(meta: ScrapeMeta): Promise<void> {
    atomicWrite(META_FILE, JSON.stringify(meta, null, 2));
}

/** Run promises in batches of `n` with optional delay between batches */
async function batchRun<T, R>(
    items: T[],
    n: number,
    delayMs: number,
    fn: (item: T) => Promise<R>,
): Promise<R[]> {
    const results: R[] = [];
    for (let i = 0; i < items.length; i += n) {
        const batch = items.slice(i, i + n);
        const batchResults = await Promise.all(batch.map(fn));
        results.push(...batchResults);
        if (i + n < items.length) await sleep(delayMs);
    }
    return results;
}

// ---------------------------------------------------------------------------
// Phase 1: Link Discovery
// ---------------------------------------------------------------------------

async function discoverLinks(): Promise<GuideLink[]> {
    console.log('\n📡 Phase 1: Discovering guide links...\n');
    const allLinks = new Map<string, GuideLink>();

    for (const catUrl of CATEGORY_URLS) {
        try {
            const html = await fetchWithRetry(catUrl);
            const $ = cheerio.load(html);

            // New CLI articles also use /guides/slug/ (without a section).
            $('a[href*="/guides/"]').each((_i, el) => {
                const href = $(el).attr('href');
                if (!href) return;

                const parsed = parseGuideUrl(href);
                if (!parsed) return;
                const canonicalUrl = parsed.url;

                // Skip category-level pages (they're not individual guides)
                if (CATEGORY_URLS.some((cu) => canonicalUrl === cu || canonicalUrl === cu.replace(/\/$/, "") + "/")) return;
                if (!allLinks.has(canonicalUrl)) {
                    allLinks.set(canonicalUrl, {
                        url: canonicalUrl,
                        section: parsed.section,
                        slug: parsed.slug,
                    });
                }
            });

            console.log(`  ✓ ${catUrl.split('/guides/')[1]?.replace(/\/$/, '') || catUrl} — ${allLinks.size} total links so far`);
        } catch (err) {
            console.error(`  ✗ Failed to fetch ${catUrl}: ${err}`);
        }
        await sleep(200);
    }

    const links = Array.from(allLinks.values());
    console.log(`\n  Found ${links.length} unique guide URLs\n`);
    return links;
}

// ---------------------------------------------------------------------------
// Phase 2: Content Extraction
// ---------------------------------------------------------------------------

function extractContent($: cheerio.CheerioAPI): { title: string; html: string } {
    // BetterDocs-based FuseBase guide pages
    const title =
        $('.betterdocs-entry-header h1').first().text().trim() ||
        $('h1').first().text().trim() ||
        $('title').text().replace(/ [-–|] FuseBase.*$/i, '').trim() ||
        'Untitled';

    // Primary: BetterDocs content container
    let contentEl = $('.betterdocs-content');

    if (contentEl.length === 0) {
        // Fallback: try other common selectors
        for (const sel of ['.entry-content', '.post-content', 'article', 'main'] as const) {
            const el = $(sel);
            if (el.length > 0) { contentEl = el; break; }
        }
    }

    if (contentEl.length === 0) {
        const body = $('body').clone();
        body.find('nav, header, footer, .sidebar, .betterdocs-sidebar, script, style, noscript').remove();
        return { title, html: body.html() || '' };
    }

    // Remove non-content elements
    contentEl.find([
        '.betterdocs-toc',           // inline table of contents
        '.betterdocs-entry-footer',  // "was this helpful?" feedback
        '.docs-navigation',          // prev/next links
        '.betterdocs-breadcrumb',    // breadcrumb trail
        '.reading-time',             // "X min read"
        '.betterdocs-mobile-nav',    // mobile nav
        '.betterdocs-sidebar',       // sidebar if nested
        'script', 'style', 'noscript',
    ].join(', ')).remove();

    return { title, html: contentEl.html() || '' };
}

async function scrapeGuide(
    link: GuideLink,
    td: TurndownService,
): Promise<{ url: string; markdown: string; title: string } | null> {
    try {
        const html = await fetchWithRetry(link.url);
        const $ = cheerio.load(html);

        const { title: rawTitle, html: contentHtml } = extractContent($);
        const title = rawTitle.replace(/\s+/g, ' ').trim();

        // Convert to markdown
        let markdown = td.turndown(contentHtml);

        // Clean up excessive blank lines
        markdown = markdown.replace(/\n{3,}/g, '\n\n').trim();

        if (!markdown) throw new Error("Guide content was empty. Keeping any previous copy.");

        // Add YAML frontmatter
        const frontmatter = [
            '---',
            `title: "${title.replace(/"/g, '\\"')}"`,
            `url: "${link.url}"`,
            `section: "${link.section}"`,
            `lastScraped: "${new Date().toISOString()}"`,
            '---',
        ].join('\n');

        return {
            url: link.url,
            markdown: `${frontmatter}\n\n# ${title}\n\n${markdown}\n`,
            title,
        };
    } catch (err) {
        console.error(`  ✗ Failed to scrape ${link.url}: ${err}`);
        return null;
    }
}

// ---------------------------------------------------------------------------
// Phase 3: Write files with change detection
// ---------------------------------------------------------------------------

async function writeGuides(
    links: GuideLink[],
    td: TurndownService,
    meta: ScrapeMeta,
    force: boolean,
): Promise<{ newCount: number; updatedCount: number; unchangedCount: number; failedCount: number }> {
    console.log('📝 Phase 2-3: Scraping and writing guides...\n');
    const stats = { newCount: 0, updatedCount: 0, unchangedCount: 0, failedCount: 0 };

    await batchRun(links, CONCURRENCY, DELAY_MS, async (link) => {
        const result = await scrapeGuide(link, td);
        if (!result) {
            stats.failedCount++;
            return;
        }

        const hash = guideHash(result.markdown);
        const existing = meta.guides[link.url];
        const filePath = join(link.section, `${link.slug}.md`);
        const absPath = join(OUTPUT_DIR, filePath);

        await mkdir(dirname(absPath), { recursive: true });
        if (!(await lstat(dirname(absPath))).isDirectory()) throw new Error('Guide section must be a real directory.');
        if (!force && existing && existsSync(absPath)) {
            const file = await lstat(absPath);
            if (!file.isFile()) throw new Error('Guide destination must be a regular file.');
            // Older caches hashed the scrape time as well. Compare the normalized article on disk.
            if (file.size <= 2 * 1024 * 1024 && guideHash(await readFile(absPath, 'utf8')) === hash) {
                existing.hash = hash;
                stats.unchangedCount++;
                process.stdout.write('.');
                return;
            }
        }
        atomicWrite(absPath, result.markdown);

        if (existing) {
            stats.updatedCount++;
            process.stdout.write('U');
        } else {
            stats.newCount++;
            process.stdout.write('+');
        }

        meta.guides[link.url] = {
            hash,
            lastUpdated: new Date().toISOString(),
            filePath,
            title: result.title,
            section: link.section,
        };
    });

    console.log('\n');
    return stats;
}

// ---------------------------------------------------------------------------
// Phase 4: Generate index
// ---------------------------------------------------------------------------

async function generateIndex(meta: ScrapeMeta): Promise<void> {
    console.log('📋 Phase 4: Generating index.md...\n');

    // Group by section
    const sections = new Map<string, { title: string; url: string; filePath: string }[]>();

    for (const [url, guide] of Object.entries(meta.guides)) {
        if (!sections.has(guide.section)) {
            sections.set(guide.section, []);
        }
        sections.get(guide.section)!.push({
            title: guide.title,
            url,
            filePath: guide.filePath,
        });
    }

    // Sort sections alphabetically, guides alphabetically within each
    const sortedSections = Array.from(sections.entries()).sort((a, b) => a[0].localeCompare(b[0]));

    let md = `---\ntitle: "FuseBase Guides Index"\nlastGenerated: "${new Date().toISOString()}"\n---\n\n`;
    md += `# FuseBase Guides\n\n`;
    md += `> Auto-generated index of all FuseBase guide pages.\n`;
    md += `> Total: **${Object.keys(meta.guides).length}** guides across **${sortedSections.length}** sections.\n\n`;

    for (const [section, guides] of sortedSections) {
        const sorted = guides.sort((a, b) => a.title.localeCompare(b.title));
        md += `## ${section} (${sorted.length})\n\n`;
        for (const guide of sorted) {
            md += `- [${guide.title}](${guide.filePath.replace(/\\/g, '/')})\n`;
        }
        md += '\n';
    }

    atomicWrite(INDEX_FILE, md);
}

// ---------------------------------------------------------------------------
// Phase 5: NotebookLM Sync
// ---------------------------------------------------------------------------

async function syncToNotebookLM(meta: ScrapeMeta, notebookId: string): Promise<void> {
    console.log(`\n🔗 Phase 5: Syncing to NotebookLM (${notebookId})...\n`);

    // Step 1: Query existing sources in the notebook
    const existingUrls = new Set<string>();
    try {
        console.log('  Checking existing sources in notebook...');
        const listOutput = execFileSync('nlm', ['source', 'list', notebookId, '--url'], {
            windowsHide: true,
            stdio: 'pipe',
            timeout: 30000,
        }).toString();
        // Parse output — format is "SOURCE_ID: URL" per line
        for (const line of listOutput.split('\n')) {
            const match = line.match(/:\s*(https?:\/\/.+)/);
            if (match) existingUrls.add(match[1].trim().replace(/\/$/, ''));
        }
        console.log(`  Found ${existingUrls.size} existing source(s) in notebook\n`);
    } catch (err) {
        throw new Error(`Could not check existing NotebookLM sources. No URLs were added. ${notebookError(err)}`, { cause: err });
    }

    // Step 2: Determine which URLs need adding
    const alreadySynced = new Set(meta.nlmSyncedUrls || []);
    const allUrls = Object.keys(meta.guides).filter(url => parseGuideUrl(url)?.url === url);
    const toSync = allUrls.filter((u) => {
        const normalized = u.replace(/\/$/, '');
        // Skip if already in notebook OR already tracked as synced
        if (existingUrls.has(normalized) || existingUrls.has(u)) {
            alreadySynced.add(u); // Mark as synced since it's already in the notebook
            return false;
        }
        if (alreadySynced.has(u)) return false;
        return true;
    });

    if (toSync.length === 0) {
        console.log('  All URLs already present in NotebookLM.\n');
        meta.nlmSyncedUrls = Array.from(alreadySynced);
        await saveMeta(meta);
        return;
    }

    console.log(`  ${allUrls.length - toSync.length} already in notebook, ${toSync.length} new URL(s) to add\n`);

    // Step 3: Add new sources
    let added = 0;
    let failed = 0;

    for (const url of toSync) {
        try {
            execFileSync('nlm', ['source', 'add', notebookId, '--url', url], {
                stdio: 'pipe', timeout: 30000, windowsHide: true,
            });
            added++;
            alreadySynced.add(url);
            process.stdout.write('+');
        } catch (err) {
            failed++;
            const msg = notebookError(err);
            if (msg.includes('expired') || msg.includes('authentication') || msg.includes('login')) {
                console.error(`\n\n  ✗ NLM auth expired after ${added} adds. Run \`nlm login\` and re-run.`);
                break;
            }
            console.error(`\n  ✗ Failed: ${url} — ${msg.trim().slice(0, 80)}`);
        }
        await sleep(NLM_RATE_LIMIT_MS);
    }

    meta.nlmSyncedUrls = Array.from(alreadySynced);
    await saveMeta(meta);

    console.log(`\n\n  NLM sync: ${added} added, ${failed} failed, ${alreadySynced.size} total synced\n`);
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

async function main(): Promise<void> {
    const { help, force = false, notebook } = guideFlags(process.argv.slice(2));
    if (help) { console.log(guideHelp); return; }
    console.log('═══════════════════════════════════════════════════════');
    console.log('  FuseBase Guide Scraper');
    console.log(`  Output: ${OUTPUT_DIR}`);
    console.log(`  Mode: ${force ? 'FORCE (re-scrape all)' : 'INCREMENTAL (changed only)'}`);
    if (notebook) console.log(`  NLM Sync: ${notebook}`);
    console.log('═══════════════════════════════════════════════════════');

    // Ensure output dir
    await mkdir(OUTPUT_DIR, { recursive: true });

    // Load existing metadata
    const meta = await loadMeta();
    const previousCount = Object.keys(meta.guides).length;

    // Phase 1: Discover links
    const links = await discoverLinks();

    if (links.length === 0) {
        console.error('No guide links found. Aborting.');
        process.exit(1);
    }

    // Phase 2-3: Scrape and write
    const td = createTurndown();
    const stats = await writeGuides(links, td, meta, force);

    // Check for removed pages
    const normalize = (u: string) => u.replace(/\/$/, "");
    const currentUrls = new Set(links.map((l) => normalize(l.url)));
    const removedUrls = Object.keys(meta.guides).filter((u) => !currentUrls.has(normalize(u)));
    if (removedUrls.length > 0) {
        console.log(`⚠ ${removedUrls.length} previously scraped page(s) no longer found:`);
        for (const u of removedUrls) {
            console.log(`   - ${u} (file: ${meta.guides[u].filePath})`);
        }
        console.log('  These files were NOT deleted. Remove manually if desired.\n');
    }

    // Phase 4: Generate index
    meta.lastRun = new Date().toISOString();
    await generateIndex(meta);
    await saveMeta(meta);

    // Phase 5: NLM sync (strictly opt-in via --sync-nlm <notebook-id>)
    if (notebook) {
        if (meta.nlmNotebookId !== notebook) meta.nlmSyncedUrls = [];
        meta.nlmNotebookId = notebook;
        await syncToNotebookLM(meta, notebook);
    }

    // Summary
    console.log('═══════════════════════════════════════════════════════');
    console.log('  Summary');
    console.log('═══════════════════════════════════════════════════════');
    console.log(`  Previous guides:  ${previousCount}`);
    console.log(`  Discovered links: ${links.length}`);
    console.log(`  New:              ${stats.newCount}`);
    console.log(`  Updated:          ${stats.updatedCount}`);
    console.log(`  Unchanged:        ${stats.unchangedCount}`);
    console.log(`  Failed:           ${stats.failedCount}`);
    console.log(`  Removed (flagged):${removedUrls.length}`);
    const totalGuides = Object.keys(meta.guides).length;
    if (notebook) {
        const synced = new Set(meta.nlmSyncedUrls);
        const syncedCount = Object.keys(meta.guides).filter(url => synced.has(url)).length;
        console.log(`  NLM synced:       ${syncedCount}/${totalGuides}`);
        if (syncedCount < totalGuides) process.exitCode = 1;
    }
    if (stats.failedCount) process.exitCode = 1;
    console.log(`\nOutput at: ${OUTPUT_DIR}`);
}

main().catch((err) => {
    console.error('Fatal error:', publicErrorMessage(err));
    process.exit(1);
});
