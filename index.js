const puppeteer = require('puppeteer-extra');
const StealthPlugin = require('puppeteer-extra-plugin-stealth');
puppeteer.use(StealthPlugin());

const OpenAI = require('openai');
const nodemailer = require('nodemailer');
const fs = require('fs-extra');
const path = require('path');
const dateFns = require('date-fns');
require('dotenv').config();

const {
    TELEGRAPH_EMAIL,
    TELEGRAPH_PASSWORD,
    EMAIL_FROM,
    EMAIL_TO,
    SMTP_HOST,
    SMTP_PORT,
    SMTP_USER,
    SMTP_PASS,
    OPENAI_API_KEY,
    MAX_ARTICLES = 60,
    MAX_INPUT_TOKENS = 1500,
    MAX_OUTPUT_TOKENS = 300
} = process.env;

const openai = new OpenAI({ apiKey: OPENAI_API_KEY });

// Setup Logging
const LOG_FILE = path.join(__dirname, 'output', 'service.log');
fs.ensureDirSync(path.join(__dirname, 'output'));

function log(message) {
    const timestamp = new Date().toISOString();
    const logMessage = `[${timestamp}] [INFO] ${message}`;
    console.log(logMessage);
    try {
        if (fs.existsSync(path.dirname(LOG_FILE))) {
            fs.appendFileSync(LOG_FILE, logMessage + '\n');
        }
    } catch (e) {
        // Silent failure for logs
    }
}

function error(message, err) {
    const timestamp = new Date().toISOString();
    const errorMessage = err ? `${message}: ${err.message}\n${err.stack}` : message;
    const logMessage = `[${timestamp}] [ERROR] ${errorMessage}`;
    console.error(logMessage);
    try {
        if (fs.existsSync(path.dirname(LOG_FILE))) {
            fs.appendFileSync(LOG_FILE, logMessage + '\n');
        }
    } catch (e) {
        // Silent failure for logs
    }
}

if (!TELEGRAPH_EMAIL || !TELEGRAPH_PASSWORD) {
    error("ERROR: TELEGRAPH_EMAIL or TELEGRAPH_PASSWORD is missing.");
    process.exit(1);
}

// Sections to exclude
const EXCLUDED_SECTIONS = [
    '/sport/', '/football/', '/cricket/', '/rugby-union/', '/tennis/', '/golf/',
    '/travel/',
    '/lifestyle/', '/fashion/', '/luxury/', '/beauty/', '/family/', '/food-and-drink/',
    '/puzzles/', '/fantasy-sports/'
];

const COOKIES_PATH = path.join(__dirname, 'cookies.json');

async function main() {
    // Ensure output directory exists for screenshots and logs
    const outputDir = path.join(__dirname, 'output');
    if (!fs.existsSync(outputDir)) {
        try { fs.mkdirSync(outputDir, { recursive: true }); } catch (e) { }
    }

    // Help Puppeteer find the browser in the Docker environment
    const executablePath = process.env.PUPPETEER_EXECUTABLE_PATH || '/usr/bin/chromium';
    log(`Using browser executable at: ${executablePath}`);

    const browser = await puppeteer.launch({
        executablePath,
        headless: "new",
        args: [
            '--no-sandbox',
            '--disable-setuid-sandbox',
            '--disable-web-security',
            '--disable-features=IsolateOrigins,site-per-process',
            '--window-size=1280,800'
        ],
        ignoreHTTPSErrors: true
    });
    const page = await browser.newPage();

    await page.setViewport({ width: 1280, height: 800 });
    await page.setUserAgent('Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36');

    try {
        let loggedIn = false;
        if (fs.existsSync(COOKIES_PATH)) {
            log('Found cookies.json, attempting to inject cookies...');
            try {
                let cookies = JSON.parse(fs.readFileSync(COOKIES_PATH, 'utf8'));
                // Filter out cookies with invalid domains or other missing required fields
                cookies = cookies.filter(c => typeof c.domain === 'string' && c.name && c.value);

                await page.setCookie(...cookies);

                // Verify if cookies worked by going to homepage and checking for login button
                await page.goto('https://www.telegraph.co.uk/', { waitUntil: 'domcontentloaded', timeout: 60000 });
                const loginButton = await page.$('.header-customer-links__item--login, a[href*="/secure/login/"]');
                if (!loginButton) {
                    log('Successfully authenticated using cookies!');
                    loggedIn = true;
                } else {
                    log('Cookies found but session appears expired. Proceeding to manual login.');
                }
            } catch (e) {
                error('Error loading cookies', e);
            }
        }

        if (!loggedIn) {
            log('No valid session cookies found. Proceeding to manual login...');
            await login(page);

            // Save successful login cookies for next time
            try {
                const cookies = await page.cookies();
                fs.writeFileSync(COOKIES_PATH, JSON.stringify(cookies, null, 2));
                log(`Saved session cookies to ${COOKIES_PATH}`);
            } catch (e) {
                log(`Warning: Could not save session cookies to ${COOKIES_PATH}: ${e.message}`);
                // Continue anyway since we are logged in
            }
        }

        // Step 2: Scrape Articles
        log('Scraping articles...');
        const rawArticles = await scrapeArticles(page);

        // Step 3: Deduplicate
        log('Deduplicating articles...');
        const uniqueArticles = deduplicateArticles(rawArticles);
        log(`Articles after deduplication: ${uniqueArticles.length}`);

        // Step 4: Summarise with AI
        log('Summarising articles with OpenAI...');
        const summaries = [];
        for (let i = 0; i < uniqueArticles.length; i++) {
            log(`[${i + 1}/${uniqueArticles.length}] Summarising: ${uniqueArticles[i].title}`);
            const summary = await summariseArticle(uniqueArticles[i]);
            if (summary) {
                summaries.push(summary);
            }
        }

        // Step 5: Generate PDF
        log(`Generating Briefing PDF with ${summaries.length} summaries...`);
        const pdfPath = await generatePDF(browser, summaries);

        // Step 6: Send Email
        if (pdfPath) {
            log(`Sending PDF to ${EMAIL_TO}...`);
            await sendEmail(pdfPath);
        }

        log('Success! Executive briefing delivered.');

    } catch (err) {
        error('Error during execution', err);
    } finally {
        await browser.close();
    }
}

async function login(page) {
    log('Navigating to login page...');

    // Help bypass advanced detection
    await page.evaluateOnNewDocument(() => {
        Object.defineProperty(navigator, 'webdriver', { get: () => false });
        window.chrome = { runtime: {} };
        Object.defineProperty(navigator, 'plugins', { get: () => [1, 2, 3, 4, 5] });
        Object.defineProperty(navigator, 'languages', { get: () => ['en-GB', 'en-US', 'en'] });
    });

    // Set more realistic headers
    await page.setExtraHTTPHeaders({
        'Accept-Language': 'en-GB,en-US;q=0.9,en;q=0.8',
        'Upgrade-Insecure-Requests': '1'
    });

    const navigate = async () => {
        let attempts = 0;
        while (attempts < 3) {
            try {
                await page.goto('https://www.telegraph.co.uk/secure/login/', { waitUntil: 'domcontentloaded', timeout: 60000 });
                return;
            } catch (err) {
                attempts++;
                log(`Login navigation attempt ${attempts} failed. Retrying...`);
                if (attempts === 3) throw err;
                await new Promise(r => setTimeout(r, 5000));
            }
        }
    };

    await navigate();

    try {
        const cookieButtonSelector = 'button[title="Accept all"], #sp_message_container_1130626 button[title="Accept all"]';
        try {
            await page.waitForSelector(cookieButtonSelector, { timeout: 15000 });
            await page.click(cookieButtonSelector);
            log('Accepted cookies.');
            await new Promise(r => setTimeout(r, 2000));
        } catch (e) {
            log('Cookie banner not found or already accepted.');
        }

        log('Waiting for login form...');
        await page.waitForSelector('input#email', { visible: true, timeout: 60000 });

        // Human-like interaction
        await page.mouse.move(200 + Math.random() * 100, 200 + Math.random() * 100, { steps: 5 });

        log('Entering email...');
        await page.click('input#email', { clickCount: 3 });
        await page.keyboard.press('Backspace');
        await page.type('input#email', TELEGRAPH_EMAIL, { delay: 150 + Math.random() * 50 });
        await new Promise(r => setTimeout(r, 1000));

        log('Clicking "Continue" button...');
        // Broader selector for the continue button
        const continueSelectors = [
            'button[type="submit"]',
            'button[data-test="login-continue"]',
            'form[name="login-email"] button',
            'button.cx-login-button',
            '#email-login-form button'
        ];

        let clicked = false;
        for (const sel of continueSelectors) {
            try {
                const btn = await page.$(sel);
                if (btn) {
                    await btn.click();
                    clicked = true;
                    log(`Clicked continue button using selector: ${sel}`);
                    break;
                }
            } catch (e) { }
        }

        if (!clicked) {
            log('Continue button not found by CSS, trying Enter key...');
            await page.keyboard.press('Enter');
        }

        // Wait significantly for the transition
        await new Promise(r => setTimeout(r, 4000));

        const pageState = await page.evaluate(() => {
            const error = document.querySelector('[role="alert"], .error-message, .technical-difficulties, [data-test="error-message"]');
            const hasPassword = !!document.querySelector('input#password');
            const bodyText = document.body.innerText;
            return { error: error ? error.innerText : null, hasPassword, bodyText };
        });

        if (pageState.error && pageState.error.includes('technical difficulties')) {
            log('Detected "technical difficulties" error. Page might be blocked by bot detection.');
            // One last-ditch effort: wait longer
            await new Promise(r => setTimeout(r, 5000));
        }

        log('Waiting for password field...');
        try {
            await page.waitForSelector('input#password', { visible: true, timeout: 60000 });
        } catch (err) {
            if (pageState.bodyText.includes('reCAPTCHA')) {
                throw new Error('Login blocked by reCAPTCHA challenge. This usually happens when the NAS IP is flagged as a bot.');
            }
            throw err;
        }

        log('Entering password...');
        await page.click('input#password');
        await page.type('input#password', TELEGRAPH_PASSWORD, { delay: 150 + Math.random() * 50 });
        await new Promise(r => setTimeout(r, 1500));

        log('Clicking login button...');
        await page.keyboard.press('Enter');

        log('Waiting for navigation...');
        const navigationPromise = page.waitForNavigation({ waitUntil: 'domcontentloaded', timeout: 90000 });
        const errorPromise = page.waitForFunction(
            () => document.body.innerText.includes("Sorry, we can't find an account") ||
                document.body.innerText.includes("technical difficulties") ||
                document.body.innerText.includes("Verification needed"),
            { timeout: 90000 }
        );

        await Promise.race([navigationPromise, errorPromise]);

        const finalState = await page.evaluate(() => document.body.innerText);
        if (finalState.includes("Sorry, we can't find an account")) {
            throw new Error("Invalid credentials.");
        }
        if (finalState.includes("technical difficulties")) {
            throw new Error("Technical difficulties after login attempt.");
        }
        if (finalState.includes("Verification needed")) {
            throw new Error("Account requires MFA or Verification (Email/SMS) which cannot be handled automatically.");
        }

        log('Logged in successfully!');

    } catch (err) {
        error('Login failed', err);
        const errorPath = path.join(__dirname, 'output', 'login-error.png');
        await page.screenshot({ path: errorPath, fullPage: true });
        log(`Saved error screenshot to ${errorPath}`);
        throw err;
    }
}

async function scrapeArticles(page) {
    log('Navigating to homepage...');
    await page.goto('https://www.telegraph.co.uk/', { waitUntil: 'domcontentloaded', timeout: 60000 });

    // Extract logical links
    const links = await page.evaluate(() => {
        const anchors = Array.from(document.querySelectorAll('a.list-headline__link'));
        return anchors.map(a => ({
            href: a.href,
            title: a.innerText.trim()
        })).filter(a => a.href && a.title);
    });

    // Deduplicate
    const uniqueLinks = [];
    const seenUrls = new Set();
    for (const link of links) {
        const urlObj = new URL(link.href);
        const cleanUrl = urlObj.origin + urlObj.pathname;
        if (!seenUrls.has(cleanUrl)) {
            seenUrls.add(cleanUrl);
            uniqueLinks.push({ ...link, href: cleanUrl });
        }
    }

    // Filter
    const validArticles = uniqueLinks.filter(link => {
        const urlObj = new URL(link.href);
        const path = urlObj.pathname.toLowerCase();

        const isBlocked = EXCLUDED_SECTIONS.some(block => path.startsWith(block));
        const isArticle = /\/\d{4}\/\d{2}\/\d{2}\//.test(path);

        return !isBlocked && isArticle;
    });

    console.log(`Found ${validArticles.length} filtered articles.`);

    // Limit articles before scraping to save time/cost
    const articlesToScrape = validArticles.slice(0, MAX_ARTICLES);
    log(`Found ${validArticles.length} filtered articles. Scraping top ${articlesToScrape.length}.`);

    const articles = [];

    for (let i = 0; i < articlesToScrape.length; i++) {
        const link = articlesToScrape[i];
        log(`[${i + 1}/${articlesToScrape.length}] Scraping: ${link.title}`);

        try {
            await page.goto(link.href, { waitUntil: 'domcontentloaded', timeout: 60000 });

            const articleData = await page.evaluate(() => {
                const titleEl = document.querySelector('h1[data-test="headline"]');
                const title = titleEl ? titleEl.innerText.trim() : '';

                const authorEls = Array.from(document.querySelectorAll('[data-test="author-name"]'));
                const author = authorEls.map(el => el.innerText.trim()).join(', ') || 'Telegraph Reporter';

                // Collect ALL paragraphs from blocks for better context
                const blocks = Array.from(document.querySelectorAll('[data-test="article-body-text"]'));
                let bodyTexts = [];

                for (const block of blocks) {
                    const blockPs = Array.from(block.querySelectorAll('p'));
                    for (const p of blockPs) {
                        bodyTexts.push(p.innerText.trim());
                    }
                }

                // Fallback if structured blocks fail
                if (bodyTexts.length === 0) {
                    const allPs = Array.from(document.querySelectorAll('article p'));
                    bodyTexts = allPs.map(p => p.innerText.trim());
                }

                return { title, author, bodyText: bodyTexts.join('\n\n') };
            });

            if (articleData.bodyText.length > 100) {
                articles.push({
                    title: articleData.title || link.title,
                    url: link.href,
                    bodyText: articleData.bodyText
                });
            } else {
                log(`Skipping ${link.href} - insufficient text found.`);
            }

            const delay = Math.floor(Math.random() * 2000) + 1000;
            await new Promise(r => setTimeout(r, delay));

        } catch (err) {
            error(`Failed to scrape ${link.href}`, err);
        }
    }

    return articles;
}

function deduplicateArticles(articles) {
    const stopWords = new Set(['the', 'a', 'an', 'in', 'on', 'of', 'to', 'is', 'as', 'at', 'by', 'for', 'with', 'and', 'or', 'but', 'from', 'its', 'it']);
    function sig(title) {
        return new Set(title.toLowerCase().split(/\W+/).filter(w => w.length > 2 && !stopWords.has(w)));
    }
    const accepted = [];
    for (const article of articles) {
        const s = sig(article.title);
        const isDupe = accepted.some(a => {
            const t = sig(a.title);
            const inter = [...s].filter(w => t.has(w)).length;
            const union = Math.max(s.size, t.size, 1);
            return inter / union >= 0.5;
        });
        if (!isDupe) accepted.push(article);
    }
    return accepted;
}

async function summariseArticle(article) {
    try {
        // Truncate input to stay within token limits (approx 4 chars per token)
        const maxChars = MAX_INPUT_TOKENS * 4;
        const truncatedText = article.bodyText.slice(0, maxChars);

        const prompt = `You are an intelligence analyst writing a classified briefing note. 
Summarise the article below using ONLY the schema provided. No other text.

RULES:
- No adjectives.
- No rhetorical framing.
- No scene-setting.
- No narrative prose.
- No paragraphs.
- Bullet format only.
- Hard word limits.
- Numbers, names, and dates are preferred content for Key Facts.

SCHEMA (return as JSON):
{
  "what_happened": "<= 18 words. One sentence. No adjectives.>",
  "key_facts": ["<bullet>", "<bullet>", "<bullet>", "<bullet>", "<bullet>"], // max 5 items; numbers/names/dates only
  "why_it_matters": "<= 18 words. No adjectives.>",
  "uncertainty": "<= 18 words. Omit if none.>"
}

ARTICLE:
Headline: ${article.title}
Content: ${truncatedText}`;

        const response = await openai.chat.completions.create({
            model: "gpt-4o-mini", // Using gpt-4o-mini as a high-performance alternative to gpt-4.1-mini
            messages: [{ role: "user", content: prompt }],
            max_tokens: parseInt(MAX_OUTPUT_TOKENS),
            temperature: 0,
            response_format: { type: "json_object" }
        });

        const result = JSON.parse(response.choices[0].message.content);
        return {
            title: article.title,
            url: article.url,
            ...result
        };
    } catch (err) {
        error(`Failed to summarise article: ${article.title}`, err);
        return null;
    }
}

async function generatePDF(browser, summaries) {
    if (!summaries || summaries.length === 0) {
        log("No summaries to generate PDF.");
        return null;
    }

    const outputDir = path.join(__dirname, 'output');
    await fs.ensureDir(outputDir);

    const dateStr = dateFns.format(new Date(), 'yyyy-MM-dd');
    const fileName = `Telegraph_Briefing_${dateStr}.pdf`;
    const filePath = path.join(outputDir, fileName);

    let htmlContent = `
    <html>
    <head>
        <style>
            body { 
                font-family: 'Helvetica Neue', Helvetica, Arial, sans-serif; 
                line-height: 1.4; 
                max-width: 850px; 
                margin: 0 auto; 
                padding: 40px; 
                color: #1a1a1a;
                background-color: #fff;
            }
            .header { 
                text-align: center; 
                border-bottom: 2px solid #000; 
                padding-bottom: 20px; 
                margin-bottom: 40px; 
            }
            .header h1 { 
                margin: 0; 
                font-size: 24px; 
                letter-spacing: 2px; 
                text-transform: uppercase; 
            }
            .header p { 
                margin: 5px 0 0; 
                font-size: 14px; 
                color: #666; 
            }
            .meta-info { 
                font-size: 12px; 
                color: #888; 
                margin-bottom: 30px; 
                text-align: right;
            }
            .article { 
                margin-bottom: 40px; 
                page-break-inside: avoid;
            }
            .headline { 
                font-size: 18px; 
                font-weight: bold; 
                margin-bottom: 12px; 
                color: #000;
                border-left: 4px solid #333;
                padding-left: 10px;
            }
            .section { 
                margin-bottom: 15px; 
            }
            .label { 
                font-size: 10px; 
                font-weight: bold; 
                text-transform: uppercase; 
                color: #666; 
                margin-bottom: 4px;
                display: block;
            }
            .content-text { 
                font-size: 13px; 
            }
            .bullet-list { 
                margin: 5px 0; 
                padding-left: 18px; 
                font-size: 13px;
            }
            .bullet-list li {
                margin-bottom: 3px;
            }
            .source-link {
                font-size: 11px;
                color: #999;
                text-decoration: none;
                margin-top: 10px;
                display: block;
            }
            hr { border: 0; border-top: 1px solid #eee; margin: 30px 0; }
            .toc { 
                margin-bottom: 50px; 
                font-size: 13px;
            }
            .toc h2 { font-size: 16px; border-bottom: 1px solid #ccc; padding-bottom: 5px; }
            .toc ul { list-style: none; padding: 0; }
            .toc li { margin-bottom: 5px; display: flex; justify-content: space-between; }
            .toc a { text-decoration: none; color: #333; }
        </style>
    </head>
    <body>
        <div class="header">
            <h1>Daily Intelligence Briefing</h1>
            <p>Generated from The Daily Telegraph — ${dateStr}</p>
        </div>

        <div class="toc">
            <h2>Summary of Intelligence (${summaries.length} items)</h2>
            <ul>
                ${summaries.map((s, i) => `<li><a href="#item-${i}">${s.title}</a></li>`).join('')}
            </ul>
        </div>

        <div style="page-break-after: always;"></div>

        ${summaries.map((s, i) => `
            <div class="article" id="item-${i}">
                <div class="headline">${s.title}</div>
                
                <div class="section">
                    <span class="label">What Happened</span>
                    <div class="content-text">${s.what_happened}</div>
                </div>

                <div class="section">
                    <span class="label">Key Facts</span>
                    <ul class="bullet-list">
                        ${s.key_facts.map(fact => `<li>${fact}</li>`).join('')}
                    </ul>
                </div>

                <div class="section">
                    <span class="label">Why It Matters</span>
                    <div class="content-text">${s.why_it_matters}</div>
                </div>

                ${s.uncertainty ? `
                <div class="section">
                    <span class="label">Uncertainty / Speculation</span>
                    <div class="content-text">${s.uncertainty}</div>
                </div>
                ` : ''}

                <a href="${s.url}" class="source-link">Source: ${s.url}</a>
                <hr />
            </div>
        `).join('')}

        <div class="meta-info">
            End of Briefing. Prepared by News-Summary Engine (gpt-4o-mini).
        </div>
    </body>
    </html>
    `;

    const page = await browser.newPage();
    await page.setContent(htmlContent, { waitUntil: 'networkidle0' });
    await page.pdf({
        path: filePath,
        format: 'A4',
        margin: { top: '15mm', right: '15mm', bottom: '15mm', left: '15mm' },
        printBackground: true
    });
    await page.close();

    return filePath;
}

async function sendEmail(attachmentPath) {
    if (!attachmentPath) return;

    const transporter = nodemailer.createTransport({
        host: SMTP_HOST,
        port: SMTP_PORT,
        secure: false, // true for 465, false for other ports
        auth: {
            user: SMTP_USER,
            pass: SMTP_PASS,
        },
    });

    const info = await transporter.sendMail({
        from: `"Daily Briefing" <${EMAIL_FROM}>`,
        to: EMAIL_TO,
        subject: `Daily Intelligence Briefing - ${dateFns.format(new Date(), 'yyyy-MM-dd')}`,
        text: 'Attached is your Daily Intelligence Briefing (PDF Edition).',
        attachments: [
            {
                filename: path.basename(attachmentPath),
                path: attachmentPath
            }
        ]
    });

    log(`Message sent: ${info.messageId}`);
}

const cron = require('node-cron');

if (require.main === module) {
    const args = process.argv.slice(2);
    if (args.includes('--schedule')) {
        const scheduleRule = process.env.SCHEDULE_RULE || '0 6 * * *';
        log(`Scheduling daily run with rule: ${scheduleRule}`);
        cron.schedule(scheduleRule, () => {
            log('Running scheduled task...');
            main().catch(err => error('Scheduled task failed', err));
        });
    } else {
        main().catch(err => error('Manual run failed', err));
    }
}

module.exports = { main };
