export function escapeHTML(value = '') {
    return String(value).replace(/[&<>"']/g, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char]);
}

export function highlight(text, query, tag = 'em') {
    text = String(text || '');
    if (!query) return escapeHTML(text);
    if (!['em', 'mark', 'strong', 'b', 'span'].includes(tag)) tag = 'em';
    const escaped = query.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    return text.split(new RegExp(`(${escaped})`, 'gi')).map((part, i) =>
        i % 2 ? `<${tag}>${escapeHTML(part)}</${tag}>` : escapeHTML(part)).join('');
}

function snippet(text, query, length, position) {
    text = String(text || '');
    const match = position ?? text.toLocaleLowerCase().indexOf(query.toLocaleLowerCase());
    const start = Math.max(0, match - Math.floor(length / 5));
    return (start ? '…' : '') + text.slice(start, start + length);
}

function textAt(text, indices) {
    const [start, end] = indices?.[0] || [];
    return Number.isInteger(start) && Number.isInteger(end) ? text.slice(start, end + 1) : '';
}

function markedText(value) {
    const match = String(value || '').match(/<(em|mark)\b[^>]*>(.*?)<\/\1>/is);
    return match?.[2].replace(/<[^>]*>/g, '') || '';
}

function searchTarget(query, text, match) {
    const normalizedQuery = String(query || '').trim().replace(/\s+/g, ' ').toLocaleLowerCase();
    const normalizedText = String(text || '').replace(/\s+/g, ' ').toLocaleLowerCase();
    return normalizedQuery && normalizedText.includes(normalizedQuery) ? query.trim() : match || query;
}

function pageSearchText(item, pages) {
    return pages?.get(item.uri) || `${item.title || ''} ${item.content || ''}`;
}

function editDistance(left, right, limit = 2) {
    const a = Array.from(left);
    const b = Array.from(right);
    if (Math.abs(a.length - b.length) > limit) return limit + 1;

    let previous = Array.from({ length: b.length + 1 }, (_value, index) => index);
    for (let i = 1; i <= a.length; i++) {
        const current = [i];
        let minimum = i;
        for (let j = 1; j <= b.length; j++) {
            current[j] = Math.min(
                current[j - 1] + 1,
                previous[j] + 1,
                previous[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1),
            );
            minimum = Math.min(minimum, current[j]);
        }
        if (minimum > limit) return limit + 1;
        previous = current;
    }
    return previous[b.length];
}

function matchedTermCount(metadata, queryTerms) {
    const matchedTerms = Object.keys(metadata);
    return queryTerms.filter(queryTerm =>
        matchedTerms.some(matchedTerm => editDistance(queryTerm, matchedTerm) <= 2)).length;
}

function matchedText(text, metadata, field, queryTerms) {
    const matchedTerms = Object.keys(metadata);
    const exactQueryTerms = new Set(queryTerms.flatMap((queryTerm, index) =>
        matchedTerms.includes(queryTerm) ? [index] : []));
    const occurrences = Object.entries(metadata).flatMap(([matchedTerm, fields]) => {
        const termIndexes = queryTerms.flatMap((queryTerm, index) =>
            exactQueryTerms.has(index)
                ? (queryTerm === matchedTerm ? [index] : [])
                : (editDistance(queryTerm, matchedTerm) <= 2 ? [index] : []));
        return (fields[field]?.position || []).map(([start, length]) => ({
            start,
            end: start + length,
            termIndexes,
        }));
    }).filter(occurrence => occurrence.termIndexes.length)
        .sort((a, b) => a.start - b.start);

    let best;
    for (let left = 0; left < occurrences.length; left++) {
        const terms = new Set();
        for (let right = left; right < occurrences.length; right++) {
            for (const index of occurrences[right].termIndexes) terms.add(index);
            const start = occurrences[left].start;
            const end = occurrences[right].end;
            if (!best || terms.size > best.termCount
                || (terms.size === best.termCount && end - start < best.end - best.start)) {
                best = { start, end, termCount: terms.size };
            }
        }
    }
    return best ? text.slice(best.start, best.end) : '';
}

function percentageTerms(record) {
    return ['title', 'tags', 'categories', 'content']
        .flatMap(field => {
            const values = Array.isArray(record[field]) ? record[field] : [record[field]];
            return values.flatMap(value => String(value || '').match(/[\p{L}\p{N}]+%/gu) || []);
        })
        .map(term => `${term.slice(0, -1)}percent`)
        .join(' ');
}

function matchedPercentageTerm(item, query) {
    const terms = (query.match(/[\p{L}\p{N}]+\s*%/gu) || [])
        .map(term => term.replace(/\s+/g, ''));
    for (const term of terms) {
        for (const text of [item.title, item.content]) {
            const index = String(text || '').toLocaleLowerCase().indexOf(term.toLocaleLowerCase());
            if (index >= 0) return text.slice(index, index + term.length);
        }
    }
    if (terms.length) {
        for (const text of [item.title, item.content]) {
            const match = String(text || '').match(/[\p{L}\p{N}]+%/u);
            if (match) return match[0];
        }
    }
    return '';
}

// One client is shared by the desktop/mobile inputs. A failed load can be retried.
export class SearchClient {
    constructor(config, { globals = typeof window === 'undefined' ? globalThis : window, fetcher = (...args) => fetch(...args), importer = url => import(url) } = {}) {
        this.config = config;
        this.globals = globals;
        this.fetcher = fetcher;
        this.importer = importer;
    }

    async load() {
        if (!this.loading) this.loading = this.initialize().catch(error => {
            this.loading = undefined;
            throw error;
        });
        return this.loading;
    }

    async initialize() {
        const config = this.config;
        if (config.type === 'pagefind') {
            const pagefind = await this.importer(`${config.pagefindBasePath || '/_pagefind/'}pagefind.js`);
            await pagefind.options({ baseUrl: config.pagefindBaseURL || '/' });
            await pagefind.init();
            return pagefind;
        }
        if (config.type === 'algolia') {
            return this.globals['algoliasearch/lite'].liteClient(config.algoliaAppID, config.algoliaSearchKey);
        }
        const response = await this.fetcher(config.fuseIndexURL || config.lunrIndexURL);
        if (!response.ok) throw new Error(`Search index: HTTP ${response.status}`);
        const records = await response.json();
        this.pageContent = new Map();
        for (const record of records) {
            const pageContent = [record.title, record.content].filter(Boolean).join(' ');
            this.pageContent.set(record.uri, `${this.pageContent.get(record.uri) || ''} ${pageContent}`.trim());
        }
        if (config.type === 'fuse') return new this.globals.Fuse(records, {
            isCaseSensitive: false, minMatchCharLength: 2, threshold: 0.3,
            keys: [{ name: 'title', weight: 5 }, { name: 'tags', weight: 2 }, { name: 'categories', weight: 2 }, { name: 'content', weight: 1 }],
            ...config.fuseOpts, includeMatches: true,
        });
        const lunr = this.globals.lunr;
        this.records = Object.fromEntries(records.map(record => [record.objectID, record]));
        const searchableRecords = records.map(record => ({
            ...record,
            percentageTerms: percentageTerms(record),
        }));
        return lunr(function () {
            if (config.lunrLanguageCode) this.use(lunr[config.lunrLanguageCode]);
            this.ref('objectID');
            this.field('title', { boost: 50 });
            this.field('tags', { boost: 20 });
            this.field('categories', { boost: 20 });
            this.field('content', { boost: 10 });
            this.field('percentageTerms', { boost: 10 });
            this.metadataWhitelist = ['position'];
            searchableRecords.forEach(record => this.add(record));
        });
    }

    async search(query) {
        if (!query.trim()) return [];
        const engine = await this.load();
        const max = this.config.maxResultLength || 10;
        const length = this.config.snippetLength || 50;
        let results;
        if (this.config.type === 'fuse') {
            results = engine.search(query).map(({ item, matches }) => {
                const contentMatch = matches?.find(match => match.key === 'content');
                const titleMatch = matches?.find(match => match.key === 'title');
                return {
                    ...item,
                    searchTerm: searchTarget(query, pageSearchText(item, this.pageContent),
                        textAt(item.content || '', contentMatch?.indices)
                            || textAt(item.title || '', titleMatch?.indices)),
                    context: snippet(item.content, query, length, contentMatch?.indices[0]?.[0]),
                };
            });
        } else if (this.config.type === 'pagefind') {
            const response = await engine.search(query);
            results = (await Promise.all(response.results.slice(0, max).map(result => result.data()))).map(item => ({
                uri: item.url, title: item.meta?.title || '', date: item.meta?.date || '',
                context: snippet(item.content || '', query, length),
                searchTerm: searchTarget(query, `${item.meta?.title || ''} ${item.content || ''}`, markedText(item.excerpt)),
            }));
        } else if (this.config.type === 'algolia') {
            const { results: [{ hits }] } = await engine.search({ requests: [{
                indexName: this.config.algoliaIndex, query, offset: 0, length: max * 8,
                attributesToHighlight: ['title', 'content'], attributesToSnippet: [],
            }] });
            results = hits.map(item => ({
                ...item,
                context: snippet(item.content, query, length),
                searchTerm: searchTarget(query, pageSearchText(item, this.pageContent),
                    markedText(item._highlightResult?.content?.value)
                        || markedText(item._highlightResult?.title?.value)),
            }));
        } else {
            let matches;
            const lunr = this.globals.lunr;
            const searchQuery = query.replace(/([\p{L}\p{N}]+)\s*%/gu, '$1percent');
            const queryTerms = lunr.tokenizer(searchQuery).map(token =>
                lunr.stemmer(token).toString().toLocaleLowerCase());
            try {
                matches = engine.search(lunr.queryHandler ? lunr.queryHandler(searchQuery) : searchQuery);
            } catch (error) {
                if (error.name !== 'QueryParseError') throw error;
                matches = [];
            }
            const fuzzyQuery = searchQuery
                .match(/[\p{L}\p{N}]+/gu)
                ?.map(term => term.length >= 3 ? `${term}~2` : term)
                .join(' ');
            if (fuzzyQuery && fuzzyQuery !== searchQuery) {
                const currentCoverage = Math.max(0, ...matches.map(({ matchData: { metadata } }) =>
                    matchedTermCount(metadata, queryTerms)));
                if (currentCoverage < queryTerms.length) {
                    const fuzzyMatches = engine.search(fuzzyQuery);
                    const fuzzyCoverage = Math.max(0, ...fuzzyMatches.map(({ matchData: { metadata } }) =>
                        matchedTermCount(metadata, queryTerms)));
                    if (fuzzyCoverage > currentCoverage) matches = fuzzyMatches;
                }
            }
            results = matches.map(({ ref, matchData: { metadata } }) => {
                const item = this.records[ref];
                const contentPositions = Object.values(metadata).flatMap(match => match.content?.position || []);
                const positions = contentPositions.map(([start]) => start);
                return {
                    ...item,
                    searchTerm: searchTarget(query, pageSearchText(item, this.pageContent),
                        matchedPercentageTerm(item, query)
                            || matchedText(item.content || '', metadata, 'content', queryTerms)
                            || matchedText(item.title || '', metadata, 'title', queryTerms)),
                    context: snippet(item.content, query, length, positions.length ? Math.min(...positions) : undefined),
                };
            });
        }
        const unique = new Map();
        for (const item of results) {
            if (!unique.has(item.uri)) unique.set(item.uri, item);
            if (unique.size === max) break;
        }
        return [...unique.values()];
    }
}
