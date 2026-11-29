require('dotenv').config();

// axios reads HTTP(S)_PROXY from the environment. Accept PROXY from .env as an alias.
if (process.env.PROXY && !process.env.HTTPS_PROXY && !process.env.https_proxy) {
    const proxy = process.env.PROXY.trim();
    process.env.HTTPS_PROXY = /^[a-z]+:\/\//i.test(proxy) ? proxy : `http://${proxy}`;
}

const axios = require('axios');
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
    const rotating = Boolean(env.PROXY || env.HTTPS_PROXY || env.https_proxy);
    const defaultConcurrency = rotating ? DEFAULT_CONCURRENCY_ROTATING : DEFAULT_CONCURRENCY;

    return {
        length,
        hyphen,
        alphabet: numbers ? LOWER + DIGITS : LOWER,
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
const createProber = ({ concurrency, rotating }) => {
    const http = axios.create({
        baseURL: 'https://github.com/',
        timeout: REQUEST_TIMEOUT_MS,
        maxRedirects: 0, // a redirect means the name belongs to a renamed account, so it's taken
        validateStatus: () => true,
        httpsAgent: new https.Agent({ keepAlive: true, maxSockets: concurrency }),
    });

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

            let status;
            try {
                // HEAD skips the page body, and github.com (not www.github.com) avoids an extra 301 hop.
                ({ status } = await http.head(`/${username}`));
            } catch (err) {
                if (attempt === MAX_ATTEMPTS) throw err;
                await sleep(1000 * attempt);
                continue;
            }

            if (status === 404) return 'available';
            if (status === 200 || status === 410 || (status >= 300 && status < 400)) return 'taken';

            if (status === 429 || status >= 500) {
                const wait = RATE_LIMIT_PAUSE_MS * attempt;
                if (rotating) {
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

const record = (username, result) => {
    if (result === 'taken') {
        console.log(`\x1b[31mUSERNAME TAKEN: ${username}\x1b[0m`);
        fs.appendFileSync(TakenFile, `${username}\n`);
    } else {
        console.log(`\x1b[32mUSERNAME AVAILABLE: ${username}\x1b[0m`);
        fs.appendFileSync(NotTakenFile, `${username}\n`);
    }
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
    const probe = createProber(config);
    const stats = { taken: 0, available: 0, errors: 0 };

    const summary = () =>
        console.log(`Done. taken=${stats.taken} available=${stats.available} errors=${stats.errors}`);

    const worker = async () => {
        for (let username = nextCandidate(); username !== null; username = nextCandidate()) {
            try {
                const result = await probe(username);
                stats[result]++;
                record(username, result);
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
