const axios = require('axios');
const { chromium } = require('playwright');

function requiredEnv(name) {
    const value = process.env[name];
    if (!value) {
        throw new Error(`Missing ${name}`);
    }
    return value;
}

const allowedHosts = (process.env.STREAM_ALLOWED_HOSTS || '')
    .split(',')
    .map((host) => host.trim().toLowerCase())
    .filter(Boolean);

function isAllowedHttpsUrl(value) {
    try {
        const url = new URL(value);
        return url.protocol === 'https:' && allowedHosts.some(
            (host) => url.hostname === host ||
                url.hostname.endsWith(`.${host}`)
        );
    } catch {
        return false;
    }
}

function validateUpdateUrl(value) {
    let url;

    try {
        url = new URL(value);
    } catch {
        throw new Error('UPDATE_URL must be an absolute HTTPS URL');
    }

    if (
        url.protocol !== 'https:' ||
        url.username ||
        url.password ||
        url.port ||
        url.pathname !== '/update-stream' ||
        url.search ||
        url.hash
    ) {
        throw new Error('UPDATE_URL must be the HTTPS /update-stream endpoint');
    }
}

function isPlaylistPath(path) {
    return path.toLowerCase().endsWith('.m3u8');
}

function isHlsResource(request, contentType = '') {
    let url;

    try {
        url = new URL(request.url());
    } catch {
        return false;
    }

    if (!isAllowedHttpsUrl(url.href)) {
        return false;
    }

    const path = url.pathname.toLowerCase();
    const type = contentType.toLowerCase();

    return isPlaylistPath(path) ||
        /\.(ts|aac|m4s|mp4|mp3|key|cmfv|cmfa)$/.test(path) ||
        request.resourceType() === 'media' ||
        type.includes('mpegurl') ||
        type.startsWith('audio/') ||
        type.startsWith('video/');
}

async function main() {
    const sourcePageUrl = requiredEnv('SOURCE_PAGE_URL');
    const username = requiredEnv('LOGIN_USERNAME');
    const password = requiredEnv('LOGIN_PASSWORD');
    const updateUrl = requiredEnv('UPDATE_URL');
    const updateSecret = requiredEnv('UPDATE_SECRET');

    validateUpdateUrl(updateUrl);

    if (allowedHosts.length === 0) {
        throw new Error('Missing STREAM_ALLOWED_HOSTS');
    }

    const usernameSelector = process.env.LOGIN_USERNAME_SELECTOR ||
        'input[autocomplete="username"], input[type="email"], input[name*="user" i], input[type="text"]';
    const passwordSelector = process.env.LOGIN_PASSWORD_SELECTOR ||
        'input[type="password"]';
    const submitSelector = process.env.LOGIN_SUBMIT_SELECTOR ||
        'button[type="submit"], input[type="submit"]';

    let phase = 'starting browser';
    let browser;

    try {
        browser = await chromium.launch({ headless: true });
        const context = await browser.newContext();
        const page = await context.newPage();

        let playlistUrl = '';
        let resolvePlaylist;
        const playlistFound = new Promise((resolve) => {
            resolvePlaylist = resolve;
        });
        const capturedCookies = new Map();
        const seenRequests = new WeakSet();
        const headerTasks = [];

        function trackRequest(request, contentType = '') {
            if (!isHlsResource(request, contentType) ||
                seenRequests.has(request)) {
                return;
            }

            seenRequests.add(request);
            const resourceUrl = new URL(request.url());

            if (
                isPlaylistPath(resourceUrl.pathname) ||
                contentType.toLowerCase().includes('mpegurl')
            ) {
                playlistUrl = request.url();
                resolvePlaylist(playlistUrl);
            }

            const task = request.allHeaders().then((headers) => {
                if (headers.cookie) {
                    capturedCookies.set(resourceUrl.origin, headers.cookie);
                }
            }).catch(() => {
                // A failed header read is handled by checking the playlist cookie below.
            });

            headerTasks.push(task);
        }

        page.on('request', (request) => trackRequest(request));
        page.on('response', (response) => {
            trackRequest(
                response.request(),
                response.headers()['content-type'] || ''
            );
        });

        phase = 'opening source page';
        await page.goto(sourcePageUrl, {
            waitUntil: 'domcontentloaded',
            timeout: 60000
        });

        const passwordInput = page.locator(passwordSelector).first();

        if (await passwordInput.count()) {
            phase = 'signing in';
            const usernameInput = page.locator(usernameSelector).first();

            if (!(await usernameInput.count())) {
                throw new Error('Username field not found');
            }

            await usernameInput.fill(username);
            await passwordInput.fill(password);

            const submitButton = page.locator(submitSelector).first();
            if (await submitButton.count()) {
                await submitButton.click();
            } else {
                await passwordInput.press('Enter');
            }

            await page.waitForTimeout(2500);
            await page.goto(sourcePageUrl, {
                waitUntil: 'domcontentloaded',
                timeout: 60000
            });
        }

        if (process.env.PLAYER_START_SELECTOR) {
            phase = 'starting player';
            await page.locator(process.env.PLAYER_START_SELECTOR)
                .click({ timeout: 15000 });
        }

        phase = 'waiting for playlist request';
        let playlistTimeout;
        await Promise.race([
            playlistFound,
            new Promise((_, reject) => {
                playlistTimeout = setTimeout(
                    () => reject(new Error('Playlist request timed out')),
                    45000
                );
            })
        ]);
        clearTimeout(playlistTimeout);

        // Give the player time to request segments and their session headers.
        await page.waitForTimeout(5000);
        await Promise.all(headerTasks);

        if (!playlistUrl) {
            throw new Error('No playlist request was captured');
        }

        const playlistOrigin = new URL(playlistUrl).origin;
        if (!capturedCookies.has(playlistOrigin)) {
            throw new Error('No playlist session cookie was captured');
        }

        phase = 'updating proxy';
        await axios.post(
            updateUrl,
            {
                newUrl: playlistUrl,
                cookies: Object.fromEntries(capturedCookies)
            },
            {
                headers: {
                    Authorization: `Bearer ${updateSecret}`,
                    'Content-Type': 'application/json'
                },
                timeout: 30000
            }
        );

        console.log('Stream update sent successfully.');
    } catch (error) {
        console.error(`Checker failed while ${phase}: ${error.name || 'Error'}`);
        process.exitCode = 1;
    } finally {
        if (browser) {
            await browser.close();
        }
    }
}

main().catch((error) => {
    console.error(`Checker setup failed: ${error.message}`);
    process.exitCode = 1;
});
