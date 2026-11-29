require('dotenv').config();
const fs = require('node:fs');
const path = require('node:path');

const GITHUB_API_URL = 'https://github.com/account/rename_check?suggest_usernames=true';
const NotTaken = path.join(__dirname, 'Status', 'NotTaken.txt');
const Taken = path.join(__dirname, 'Status', 'Taken.txt');
const Available = path.join(__dirname, 'Status', 'Available.txt');
const delayTime = Number.parseInt(process.env.DELAY_MS, 10) || 70;
// Rewrite NotTaken.txt this often instead of after every username (that was O(n^2) disk I/O).
const FLUSH_EVERY = 25;

const readList = (file) => {
  try {
    return fs.readFileSync(file, 'utf-8').split(/\r?\n/).map(line => line.trim()).filter(Boolean);
  } catch (err) {
    if (err.code === 'ENOENT') return [];
    throw err;
  }
};

// Usernames still awaiting verification. Kept in memory and flushed to disk in batches.
const pending = new Set(readList(NotTaken));

const persistPending = () => {
  // Always end with a newline so later appends (checker.js) don't join onto the last line.
  fs.writeFileSync(NotTaken, [...pending].map(user => `${user}\n`).join(''));
};

let credentialsIndex = 1;
let COOKIE = process.env.COOKIE;
let TOKEN = process.env.Token;

const delay = (ms) => new Promise(resolve => setTimeout(resolve, ms));

const hasBackupCredentials = Boolean(process.env.COOKIE2 && process.env.Token2);
const BLOCK_WAIT_SECONDS = Number.parseInt(process.env.BLOCK_WAIT_SECONDS, 10) || 300;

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
      return true;
    }
    if (text.includes('is available')) {
      console.log(`\x1b[32mUsername "${username}" is available.\x1b[0m`);
      return false;
    }
    if (text.includes('is unavailable')) {
      console.log(`\x1b[33mUsername "${username}" is unavailable.\x1b[0m`);
      return 'true';
    }
    console.log("\x1b[31mTemporarily blocked by Github.\x1b[0m");
    await handleBlock();
    return null;
  } catch (error) {
    console.error(`Error checking username "${username}":`, error);
    return null;
  }
};

const recordStatus = (username, status) => {
  if (status === true) {
    fs.appendFileSync(Taken, `${username}\n`);
  } else if (status === false) {
    fs.appendFileSync(Available, `${username}\n`);
  } else {
    return false; // unresolved: stays pending for the next run
  }
  pending.delete(username);
  return true;
};

const checkUsernames = async () => {
  let changes = 0;

  process.once('SIGINT', () => {
    persistPending();
    process.exit(130);
  });

  for (const username of [...pending]) {
    const status = await checkUsername(username);
    if (status !== null && recordStatus(username, status) && ++changes % FLUSH_EVERY === 0) {
      persistPending();
    }
    await delay(delayTime);
  }

  persistPending();
};

checkUsernames();
