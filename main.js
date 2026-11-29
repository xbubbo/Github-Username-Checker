require('dotenv').config();
const fs = require('node:fs');
const path = require('node:path');

// checker.js writes Status/Checker. main.js reads its lists and writes Status/Main.
const CHECKER_DIR = path.join(__dirname, 'Status', 'Checker');
const MAIN_DIR = path.join(__dirname, 'Status', 'Main');
const CheckerTaken = path.join(CHECKER_DIR, 'Taken.txt');
const CheckerNotTaken = path.join(CHECKER_DIR, 'NotTaken.txt');
const MainTaken = path.join(MAIN_DIR, 'Taken.txt');
const MainAvailable = path.join(MAIN_DIR, 'Available.txt');
const MainUnavailable = path.join(MAIN_DIR, 'Unavailable.txt');

const GITHUB_API_URL = 'https://github.com/account/rename_check?suggest_usernames=true';
const delayTime = Number.parseInt(process.env.DELAY_MS, 10) || 70;

const readList = (file) => {
  try {
    return fs.readFileSync(file, 'utf-8').split(/\r?\n/).map(line => line.trim()).filter(Boolean);
  } catch (err) {
    if (err.code === 'ENOENT') return [];
    throw err;
  }
};

// Names already decided by either script are skipped. Everything else in Checker/NotTaken is checked.
fs.mkdirSync(MAIN_DIR, { recursive: true });
const decided = new Set([
  ...readList(CheckerTaken),
  ...readList(MainTaken),
  ...readList(MainAvailable),
  ...readList(MainUnavailable),
]);
const queue = [...new Set(readList(CheckerNotTaken))].filter(name => !decided.has(name));
const OUTPUT = {
  taken: MainTaken,
  available: MainAvailable,
  unavailable: MainUnavailable,
};

let credentialsIndex = 1;
let COOKIE = process.env.COOKIE;
let TOKEN = process.env.Token;

const delay = (ms) => new Promise(resolve => setTimeout(resolve, ms));

const hasBackupCredentials = Boolean(process.env.COOKIE2 && process.env.Token2);
const BLOCK_WAIT_SECONDS = Number.parseInt(process.env.BLOCK_WAIT_SECONDS, 10) || 60;

// Returns false when there is no backup account to switch to.
const switchCredentials = () => {
  if (!hasBackupCredentials) return false;
  if (credentialsIndex === 1) {
    console.log('Switching to backup API credentials');
    COOKIE = process.env.COOKIE2;
    TOKEN = process.env.Token2;
    credentialsIndex = 2;
  } else {
    console.log('Switching back to main API credentials');
    COOKIE = process.env.COOKIE;
    TOKEN = process.env.Token;
    credentialsIndex = 1;
  }
  return true;
};

// GitHub blocked a request: switch accounts if a backup exists, otherwise wait before trying again.
const handleBlock = async () => {
  if (switchCredentials()) return;
  console.log(`No backup credentials set. Waiting ${BLOCK_WAIT_SECONDS}s before continuing.`);
  await delay(BLOCK_WAIT_SECONDS * 1000);
};

// Returns 'taken' | 'available' | 'unavailable', or null when the answer is unusable (retry next run).
const checkUsername = async (username) => {
  const boundary = '----WebKitFormBoundaryKomxIwtBpGRoumtM';
  const body = `--${boundary}\r\nContent-Disposition: form-data; name="authenticity_token"\r\n\r\n${TOKEN}\r\n--${boundary}\r\nContent-Disposition: form-data; name="value"\r\n\r\n${username}\r\n--${boundary}--\r\n`;

  try {
    const response = await fetch(GITHUB_API_URL, {
      method: 'POST',
      headers: {
        'accept': '*/*',
        'accept-language': 'en-US,en;q=0.9',
        'content-type': `multipart/form-data; boundary=${boundary}`,
        'priority': 'u=1, i',
        'sec-ch-ua': '"Chromium";v="128", "Not;A=Brand";v="24", "Google Chrome";v="128"',
        'sec-ch-ua-mobile': '?0',
        'sec-ch-ua-platform': '"Windows"',
        'sec-fetch-dest': 'empty',
        'sec-fetch-mode': 'cors',
        'sec-fetch-site': 'same-origin',
        'Cookie': COOKIE,
        'Referer': 'https://github.com/settings/admin',
        'Referrer-Policy': 'strict-origin-when-cross-origin',
      },
      body,
    });

    const text = await response.text();

    if (text.includes('<title>Rate limit</title>')) {
      console.log("Rate limit exceeded.");
      await handleBlock();
      return null;
    }
    if (text.includes('is not available')) {
      console.log(`\x1b[31mUsername "${username}" is taken.\x1b[0m`);
      return 'taken';
    }
    if (text.includes('is available')) {
      console.log(`\x1b[32mUsername "${username}" is available.\x1b[0m`);
      return 'available';
    }
    if (text.includes('is unavailable')) {
      // GitHub reserves some names (e.g. "api"), so they can't be used at all.
      console.log(`\x1b[33mUsername "${username}" is unavailable.\x1b[0m`);
      return 'unavailable';
    }
    console.log("\x1b[31mTemporarily blocked by Github.\x1b[0m");
    await handleBlock();
    return null;
  } catch (error) {
    console.error(`Error checking username "${username}":`, error);
    return null;
  }
};

const checkUsernames = async () => {
  console.log(`${queue.length} usernames to check (${decided.size} already decided).`);
  for (const username of queue) {
    const status = await checkUsername(username);
    if (status !== null) {
      // Appended right away, so progress survives a crash or Ctrl+C.
      fs.appendFileSync(OUTPUT[status], `${username}\n`);
    }
    await delay(delayTime);
  }
  console.log('Done.');
};

checkUsernames();
