require('dotenv').config();
const axios = require('axios');
const { HttpsProxyAgent } = require('https-proxy-agent');
const https = require('node:https');
const fs = require('node:fs');
const path = require('node:path');
const { randomInt } = require('node:crypto');

const STATUS_DIR = path.join(__dirname, 'Status');
const TakenFile = path.join(STATUS_DIR, 'Taken.txt');
const NotTakenFile = path.join(STATUS_DIR, 'NotTaken.txt');
const AvailableFile = path.join(STATUS_DIR, 'Available.txt');

const LOWER = 'abcdefghijklmnopqrstuvwxyz';
const DIGITS = '0123456789';
const DEFAULT_LENGTH = 3;
const MIN_LENGTH = 2;
const MAX_LENGTH = 5;
const DEFAULT_CONCURRENCY = 10;
// A rotating proxy spreads requests over many IPs, so more parallel requests are reasonable.
const DEFAULT_CONCURRENCY_ROTATING = 30;
const MAX_CONCURRENCY = 100;
const REQUEST_TIMEOUT_MS = 10_000;
const MAX_ATTEMPTS = 6;
const RATE_LIMIT_PAUSE_MS = 4_000;
// After this many consecutive already-checked candidates, the space is considered exhausted.
const MAX_CONSECUTIVE_DUPLICATES = 100_000;

const isTrue = (value) => String(value ?? '').trim().toLowerCase() === 'true';
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const parseIntInRange = (value, fallback, min, max) => {
    const n = Number.parseInt(value, 10);
    if (!Number.isFinite(n)) return fallback;
    return Math.min(max, Math.max(min, n));
};

// Accepts "host:port" or a full URL (with optional user:pass@). Returns undefined when unset.
const normalizeProxy = (value) => {
    const proxy = String(value ?? '').trim();
    if (!proxy) return undefined;
    return /^[a-z]+:\/\//i.test(proxy) ? proxy : `http://${proxy}`;
};

const loadConfig = (env = process.env) => {
    let length = Number.parseInt(env.LENGTH, 10) || DEFAULT_LENGTH;
    if (length < MIN_LENGTH || length > MAX_LENGTH) {
        console.error(`Unsupported username length: ${length}. Using default length ${DEFAULT_LENGTH}.`);
        length = DEFAULT_LENGTH;
    }

    let hyphen = isTrue(env.HYPHEN);
    if (hyphen && length < 3) {
        console.error(`HYPHEN needs LENGTH 3 or more (got ${length}). Ignoring HYPHEN.`);
        hyphen = false;
    }

    const numbers = isTrue(env.NUMBERS);
    const proxyUrl = normalizeProxy(env.PROXY || env.HTTPS_PROXY || env.https_proxy);
    const rotating = Boolean(proxyUrl);
    const defaultConcurrency = rotating ? DEFAULT_CONCURRENCY_ROTATING : DEFAULT_CONCURRENCY;

    return {
        length,
        hyphen,
        alphabet: numbers ? LOWER + DIGITS : LOWER,
        proxyUrl,
        rotating,
        concurrency: parseIntInRange(env.CONCURRENCY, defaultConcurrency, 1, MAX_CONCURRENCY),
    };
};

// Lowercase names from a status file, one per line. Missing file = empty list.
const loadList = (file) => {
    try {
        return fs
            .readFileSync(file, 'utf8')
            .split(/\r?\n/)
            .map((line) => line.trim().toLowerCase())
            .filter(Boolean);
    } catch (err) {
        if (err.code === 'ENOENT') return [];
        throw err;
    }
};

// Returns a function that yields a random, never-before-seen username, or null when the space looks exhausted.
const createCandidateGenerator = ({ length, hyphen, alphabet }, known = []) => {
    const checked = new Set(known);

    const build = () => {
        const baseLength = hyphen ? length - 1 : length;
        let name = '';
        for (let i = 0; i < baseLength; i++) {
            name += alphabet[randomInt(alphabet.length)];
        }
        if (hyphen) {
            // Hyphen goes strictly inside the name, so it never starts/ends with '-' or doubles up.
            const pos = randomInt(1, baseLength);
            name = `${name.slice(0, pos)}-${name.slice(pos)}`;
        }
        return name;
    };

    return () => {
        for (let misses = 0; misses < MAX_CONSECUTIVE_DUPLICATES; misses++) {
            const name = build();
            if (!checked.has(name)) {
                checked.add(name);
                return name;
            }
        }
        return null;
    };
};

// Returns an async function: username -> 'taken' | 'available'. Throws if it cannot get a usable answer.
// On a single IP, a rate limit pauses every worker. With a rotating proxy, only the one request backs off,
// because the next request will usually leave from a different IP.
const createAgent = ({ concurrency, proxyUrl }) =>
    proxyUrl
        ? new HttpsProxyAgent(proxyUrl, { keepAlive: true, maxSockets: concurrency })
        : new https.Agent({ keepAlive: true, maxSockets: concurrency });

// Rough size of one HEAD request as axios sends it (request line plus default headers).
const REQUEST_BYTES = Buffer.byteLength(
    'HEAD /username HTTP/1.1\r\nHost: github.com\r\nAccept: application/json, text/plain, */*\r\n' +
    'User-Agent: axios/1.21.1\r\nAccept-Encoding: gzip, compress, deflate, br\r\nConnection: keep-alive\r\n\r\n'
);

// Approximate wire size of a response's status line and headers (TLS overhead not included).
const approxResponseBytes = (response) => {
    let bytes = `HTTP/1.1 ${response.status} ${response.statusText || ''}\r\n`.length + 2;
    for (const [name, value] of Object.entries(response.headers || {})) {
        bytes += `${name}: ${value}\r\n`.length;
    }
    return bytes;
};

// Rolling totals over the last few seconds: bytes sent/received and completed checks.
const createMeter = (windowMs = 5_000) => {
    const startedAt = Date.now();
    const events = [];
    const prune = (now) => {
        while (events.length && now - events[0].t > windowMs) events.shift();
    };
    return {
        add(up, down, checks = 0) {
            const now = Date.now();
            events.push({ t: now, up, down, checks });
            prune(now);
        },
        rates() {
            const now = Date.now();
            prune(now);
            // Divide by the time actually covered, so the first seconds aren't underreported.
            const span = Math.max(1, Math.min(windowMs, now - startedAt) / 1000);
            let up = 0, down = 0, checks = 0;
            for (const e of events) {
                up += e.up;
                down += e.down;
                checks += e.checks;
            }
            return {
                upKbps: (up * 8) / 1000 / span,
                downKbps: (down * 8) / 1000 / span,
                checksPerSec: checks / span,
            };
        },
    };
};

const createProber = ({ concurrency, rotating, proxyUrl }, meter) => {
    let agent = createAgent({ concurrency, proxyUrl });
    const makeClient = (httpsAgent) =>
        axios.create({
            baseURL: 'https://github.com/',
            timeout: REQUEST_TIMEOUT_MS,
            maxRedirects: 0, // a redirect means the name belongs to a renamed account, so it's taken
            validateStatus: () => true,
            httpsAgent,
            proxy: proxyUrl ? false : undefined, // our agent already goes through the proxy
        });
    let http = makeClient(agent);

    // A proxy keeps a connection on one exit IP, so connections are reused until GitHub limits that IP.
    // On a limit, the next requests open a fresh connection, which usually means a new IP.
    const switchConnection = (usedAgent) => {
        if (usedAgent !== agent) return; // another worker already switched
        const old = agent;
        agent = createAgent({ concurrency, proxyUrl });
        http = makeClient(agent);
        setTimeout(() => old.destroy(), REQUEST_TIMEOUT_MS);
    };

    let pausedUntil = 0;
    const pauseAll = (ms) => {
        pausedUntil = Math.max(pausedUntil, Date.now() + ms);
    };
    const waitForPause = async () => {
        const wait = pausedUntil - Date.now();
        if (wait > 0) await sleep(wait);
    };

    return async (username) => {
        for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
            await waitForPause();

            const usedAgent = agent;
            let response;
            try {
                // HEAD skips the page body, and github.com (not www.github.com) avoids an extra 301 hop.
                response = await http.head(`/${username}`);
            } catch (err) {
                if (attempt === MAX_ATTEMPTS) throw err;
                await sleep(1000 * attempt);
                continue;
            }
            meter.add(REQUEST_BYTES, approxResponseBytes(response));
            const { status } = response;

            if (status === 404) return 'available';
            if (status === 200 || status === 410 || (status >= 300 && status < 400)) return 'taken';

            if (status === 429 || status >= 500) {
                const wait = RATE_LIMIT_PAUSE_MS * attempt;
                if (rotating) {
                    console.log(`HTTP ${status} while checking ${username}. Switching to a new proxy connection.`);
                    switchConnection(usedAgent);
                    await sleep(Math.min(wait, 2_000));
                } else {
                    console.log(`HTTP ${status} while checking ${username}. Pausing all requests for ${wait / 1000}s.`);
                    pauseAll(wait);
                }
                continue;
            }

            throw new Error(`unexpected HTTP ${status}`);
        }
        throw new Error('gave up after repeated rate limiting');
    };
};

const record = (username, result, meter) => {
    meter.add(0, 0, 1);
    const { upKbps, downKbps, checksPerSec } = meter.rates();
    const color = result === 'taken' ? '\x1b[31m' : '\x1b[32m';
    console.log(
        `user: ${username} | status: ${color}${result}\x1b[0m | ` +
        `bw: ${upKbps.toFixed(1)}kb/${downKbps.toFixed(1)}kb | speed: ${checksPerSec.toFixed(1)}/s`
    );
    fs.appendFileSync(result === 'taken' ? TakenFile : NotTakenFile, `${username}\n`);
};

const run = async () => {
    fs.mkdirSync(STATUS_DIR, { recursive: true });

    const config = loadConfig();
    const known = [
        ...loadList(TakenFile),
        ...loadList(NotTakenFile),
        ...loadList(AvailableFile),
    ];
    console.log(
        `Skipping ${new Set(known).size} known usernames. ` +
        `length=${config.length} hyphen=${config.hyphen} concurrency=${config.concurrency}`
    );

    const nextCandidate = createCandidateGenerator(config, known);
    const meter = createMeter();
    const probe = createProber(config, meter);
    const stats = { taken: 0, available: 0, errors: 0 };

    const summary = () =>
        console.log(`Done. taken=${stats.taken} available=${stats.available} errors=${stats.errors}`);

    const worker = async () => {
        for (let username = nextCandidate(); username !== null; username = nextCandidate()) {
            try {
                const result = await probe(username);
                stats[result]++;
                record(username, result, meter);
            } catch (err) {
                stats.errors++;
                console.error(`Error checking username ${username}: ${err.message}`);
            }
        }
    };

    process.once('SIGINT', () => {
        summary();
        process.exit(0);
    });

    await Promise.all(Array.from({ length: config.concurrency }, worker));
    console.log('No untried usernames left for this configuration.');
    summary();
};

if (require.main === module) {
    run();
}

module.exports = { loadConfig, createCandidateGenerator, createProber, run };
