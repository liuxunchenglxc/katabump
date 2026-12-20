const { chromium } = require('playwright');
const axios = require('axios');
const fs = require('fs');
const path = require('path');

const TG_BOT_TOKEN = process.env.TG_BOT_TOKEN;
const TG_CHAT_ID = process.env.TG_CHAT_ID;

async function sendTelegramMessage(message, imagePath = null) {
    if (!TG_BOT_TOKEN || !TG_CHAT_ID) return;

    try {
        const url = `https://api.telegram.org/bot${TG_BOT_TOKEN}/sendMessage`;
        await axios.post(url, {
            chat_id: TG_CHAT_ID,
            text: message
        }, { timeout: 20000 });
        console.log('[Telegram] Message sent.');
    } catch (e) {
        console.error('[Telegram] Failed to send message:', e.message);
    }

    if (imagePath && fs.existsSync(imagePath)) {
        try {
            const form = new FormData();
            form.append('chat_id', TG_CHAT_ID);
            form.append('photo', new Blob([fs.readFileSync(imagePath)]), path.basename(imagePath));
            await axios.post(
                `https://api.telegram.org/bot${TG_BOT_TOKEN}/sendPhoto`,
                form,
                { timeout: 30000 }
            );
            console.log('[Telegram] Photo sent.');
        } catch (e) {
            console.error('[Telegram] Failed to send photo:', e.message);
        }
    }
}
// GitHub Actions 环境下的 Chrome 路径 (通常是 google-chrome)
const CHROME_PATH = process.env.CHROME_PATH || '/usr/bin/google-chrome';

// 确保 localhost 不走代理
process.env.NO_PROXY = 'localhost,127.0.0.1';

// --- Proxy Configuration ---
const HTTP_PROXY = process.env.HTTP_PROXY;
let PROXY_CONFIG = null;

if (HTTP_PROXY) {
    try {
        const proxyUrl = new URL(HTTP_PROXY);
        if (!['http:', 'https:', 'socks5:'].includes(proxyUrl.protocol)) {
            throw new Error(`不支持的代理协议: ${proxyUrl.protocol}`);
        }

        // Webshare 的 p.webshare.io 用户名/密码认证 HTTP 代理默认端口为 80。
        // URL 未显式填写端口时，补齐默认端口，避免生成 http://host: 这样的无效地址。
        const defaultPort = proxyUrl.protocol === 'http:' ? '80'
            : proxyUrl.protocol === 'https:' ? '443'
            : null;
        const port = proxyUrl.port || defaultPort;
        if (!port) {
            throw new Error('SOCKS5 代理必须显式指定端口');
        }

        PROXY_CONFIG = {
            server: `${proxyUrl.protocol}//${proxyUrl.hostname}:${port}`,
            username: proxyUrl.username ? decodeURIComponent(proxyUrl.username) : undefined,
            password: proxyUrl.password ? decodeURIComponent(proxyUrl.password) : undefined
        };
        console.log(`[代理] 检测到配置: 服务器=${PROXY_CONFIG.server}, 认证=${PROXY_CONFIG.username ? '是' : '否'}`);
    } catch (e) {
        console.error(`[代理] HTTP_PROXY 格式无效: ${e.message}`);
        console.error('[代理] 期望格式: http://user:pass@host:port；Webshare backbone/rotating 用户名认证可省略端口（默认 80）');
        process.exit(1);
    }
}

// 辅助函数：检测代理是否可用
async function checkProxy() {
    if (!PROXY_CONFIG) return true;

    console.log('[代理] 正在验证代理连接...');
    try {
        const proxyUrl = new URL(PROXY_CONFIG.server);
        const proxyPort = Number(proxyUrl.port || (proxyUrl.protocol === 'https:' ? 443 : 80));
        const axiosConfig = {
            proxy: {
                protocol: proxyUrl.protocol.replace(':', ''),
                host: proxyUrl.hostname,
                port: proxyPort,
                ...(PROXY_CONFIG.username && PROXY_CONFIG.password ? {
                    auth: {
                        username: PROXY_CONFIG.username,
                        password: PROXY_CONFIG.password
                    }
                } : {})
            },
            timeout: 15000
        };

        await axios.get('https://www.google.com', axiosConfig);
        console.log('[代理] 连接成功！');
        return true;
    } catch (error) {
        console.error(`[代理] 连接失败: ${error.message}`);
        return false;
    }
}

// 只等待 Turnstile 自身明确显示成功；不模拟点击或伪造验证状态。
async function waitForTurnstileSuccess(page, timeoutMs = 90000) {
    if (await page.locator('.cf-turnstile').count() === 0) {
        return { required: false, completed: true };
    }

    console.log(`   >> 检测到 Turnstile，等待正常完成（最多 ${Math.round(timeoutMs / 1000)} 秒）...`);
    const deadline = Date.now() + timeoutMs;

    while (Date.now() < deadline) {
        const token = await page
            .locator('input[name="cf-turnstile-response"]')
            .inputValue()
            .catch(() => '');

        let successMarker = false;
        for (const frame of page.frames()) {
            const frameText = await frame.locator('body').innerText().catch(() => '');
            if (/\\bSuccess!\\b/i.test(frameText)) {
                successMarker = true;
                break;
            }
        }

        if (token.trim().length > 0 && successMarker) {
            console.log('   >> Turnstile 已显示成功状态，响应字段也已生成。');
            return { required: true, completed: true };
        }
        await page.waitForTimeout(1000);
    }

    return { required: true, completed: false };
}

async function saveScreenshot(page, filename) {
    const screenshotDir = path.join(process.cwd(), 'screenshots');
    fs.mkdirSync(screenshotDir, { recursive: true });
    const screenshotPath = path.join(screenshotDir, filename);

    try {
        await page.screenshot({ path: screenshotPath, fullPage: true });
        console.log(`截图已保存至: ${screenshotPath}`);
        return screenshotPath;
    } catch (e) {
        console.error('截图保存失败:', e.message);
        return null;
    }
}



function getUsers() {
    // 从环境变量读取 JSON 字符串
    // GitHub Actions Secret: USERS_JSON = [{"username":..., "password":...}]
    try {
        if (process.env.USERS_JSON) {
            const parsed = JSON.parse(process.env.USERS_JSON);
            const users = Array.isArray(parsed) ? parsed : (parsed.users || []);
            
            // --- GitHub 原生 Secret Masking ---
            // 通知 GitHub Actions runner 将所有用户名和密码进行掩码，日志中一旦出现均自动替换为 ***
            users.forEach(u => {
                if (u.username && u.username.length > 2) {
                    console.log(`::add-mask::${u.username}`);
                }
                if (u.password && u.password.length > 2) {
                    console.log(`::add-mask::${u.password}`);
                }
            });

            return users;
        }
    } catch (e) {
        console.error('解析 USERS_JSON 环境变量错误:', e);
    }
    return [];
}

(async () => {
    const users = getUsers();
    if (users.length === 0) {
        console.log('未在 process.env.USERS_JSON 中找到用户');
        process.exit(1);
    }

    if (PROXY_CONFIG) {
        const isValid = await checkProxy();
        if (!isValid) {
            console.error('[代理] 代理无效，终止运行。');
            process.exit(1);
        }
    }

    console.log(`正在启动 Chrome (路径: ${CHROME_PATH})...`);
    const launchOptions = {
        executablePath: CHROME_PATH,
        headless: false, // GitHub Actions 通过 xvfb-run 提供虚拟显示器
        args: [
            '--no-first-run',
            '--no-default-browser-check',
            '--disable-gpu',
            '--window-size=1280,720',
            '--no-sandbox',
            '--disable-setuid-sandbox',
            '--disable-dev-shm-usage'
        ]
    };

    // 使用 Playwright 原生 proxy 配置传递代理认证。
    // BrowserContext.setHTTPCredentials() 处理的是目标网站 HTTP Auth，并非代理认证。
    if (PROXY_CONFIG) {
        launchOptions.proxy = {
            server: PROXY_CONFIG.server,
            ...(PROXY_CONFIG.username ? { username: PROXY_CONFIG.username } : {}),
            ...(PROXY_CONFIG.password ? { password: PROXY_CONFIG.password } : {})
        };
        console.log(`[代理] Chrome 将通过 Playwright 使用 ${PROXY_CONFIG.server}，代理认证=${PROXY_CONFIG.username ? '已配置' : '未配置'}`);
    }

    const browser = await chromium.launch(launchOptions);
    console.log('Chrome 启动成功！');

    const context = await browser.newContext();
    let page = await context.newPage();
    page.setDefaultTimeout(60000);

    console.log('浏览器初始化完成。');

    for (let i = 0; i < users.length; i++) {
        const user = users[i];
        console.log(`\n=== 正在处理用户 ${i + 1}/${users.length} ===`); // 隐去具体邮箱 logging

        try {
            if (page.isClosed()) {
                page = await context.newPage();
                await page.addInitScript(INJECTED_SCRIPT);
            }

            // 每次处理账号前先清理会话，再打开登录页。
            await page.goto('https://dashboard.katabump.com/auth/logout', {
                waitUntil: 'domcontentloaded'
            }).catch(() => { });

            await page.goto('https://dashboard.katabump.com/auth/login', {
                waitUntil: 'domcontentloaded'
            });
            await page.locator('#login-form').waitFor({
                state: 'visible',
                timeout: 20000
            });

            console.log('正在输入凭据...');
            const emailInput = page.locator('#email');
            const passwordInput = page.locator('#password');

            await emailInput.waitFor({ state: 'visible', timeout: 10000 });
            await passwordInput.waitFor({ state: 'visible', timeout: 10000 });
            await emailInput.fill(user.username);
            await passwordInput.fill(user.password);

            const enteredEmail = await emailInput.inputValue();
            const enteredPassword = await passwordInput.inputValue();
            if (enteredEmail !== user.username || enteredPassword !== user.password) {
                throw new Error('登录表单凭据输入校验失败');
            }
            console.log('登录凭据输入校验通过。');

            const turnstileResult = await waitForTurnstileSuccess(page, 90000);
            if (!turnstileResult.completed) {
                const reason = 'Turnstile 在 90 秒内未报告验证成功；本次登录已停止，未提交表单。';
                console.error(`   >> ❌ ${reason}`);
                const screenshotPath = await saveScreenshot(
                    page,
                    `user_${i + 1}_turnstile_pending.png`
                );
                await sendTelegramMessage(
                    `登录未执行。账号编号: ${i + 1}。原因: ${reason}`,
                    screenshotPath
                );
                continue;
            }

            console.log('正在提交登录表单...');
            await page.locator('#submit').click();

            await page.waitForURL(
                url => url.pathname !== '/auth/login' || url.searchParams.has('error'),
                { timeout: 30000 }
            ).catch(() => { });

            const loginUrl = new URL(page.url());
            if (loginUrl.pathname === '/auth/login') {
                const loginError = loginUrl.searchParams.get('error');
                const pageText = await page.locator('body').innerText().catch(() => '');
                const reason = loginError === 'captcha'
                    ? '网站拒绝了 Turnstile 验证（error=captcha）'
                    : /Incorrect password or no account/i.test(pageText)
                        ? '账号或密码错误'
                        : loginError
                            ? `登录失败（error=${loginError}）`
                            : '提交后仍停留在登录页面，登录结果无法确认';

                console.error(`   >> ❌ ${reason}；当前 URL: ${page.url()}`);
                const screenshotPath = await saveScreenshot(
                    page,
                    `user_${i + 1}_login_failed.png`
                );
                await sendTelegramMessage(
                    `登录失败。账号编号: ${i + 1}。原因: ${reason}。页面: ${page.url()}`,
                    screenshotPath
                );
                continue;
            }

            console.log(`登录跳转成功，当前页面: ${page.url()}`);

            console.log('正在寻找服务器编辑链接...');
            try {
                // 不依赖 See/查看 等可本地化的链接文字，直接按服务器编辑页 URL 定位。
                const serverEditLink = page.locator('table tbody tr a[href*="/servers/edit"]:visible').first();
                await serverEditLink.waitFor({ state: 'visible', timeout: 30000 });
                console.log(`找到服务器入口: ${await serverEditLink.getAttribute('href')}`);
                await serverEditLink.click();
            } catch (e) {
                const editLinkCount = await page.locator('a[href*="/servers/edit"]:visible').count().catch(() => 0);
                console.log(`未找到服务器编辑链接。当前 URL: ${page.url()}；匹配链接数: ${editLinkCount}`);
                continue;
            }

            // --- Renew 逻辑 ---
            let renewSuccess = false;
            // 2. 一个扁平化的主循环：尝试 Renew 整个流程 (最多 20 次)
            for (let attempt = 1; attempt <= 3; attempt++) {
                let hasCaptchaError = false;

                // 1. 如果是重试 (attempt > 1)，说明之前失败了或者刚刷新完页面
                // 我们直接开始寻找 Renew 按钮
                console.log(`\n[尝试 ${attempt}/20] 正在寻找 Renew 按钮...`);

                const renewBtn = page.getByRole('button', { name: 'Renew', exact: true }).first();
                try {
                    // 稍微等待一下，防止页面刚刷新还没渲染出来
                    await renewBtn.waitFor({ state: 'visible', timeout: 5000 });
                } catch (e) { }

                if (await renewBtn.isVisible()) {
                    await renewBtn.click();
                    console.log('Renew 按钮已点击。等待模态框...');

                    const modal = page.locator('#renew-modal');
                    try { await modal.waitFor({ state: 'visible', timeout: 5000 }); } catch (e) {
                        console.log('模态框未出现？重试中...');
                        continue;
                    }

                    // 准备点击模态框中的确认 Renew 按钮
                    const confirmBtn = modal.getByRole('button', { name: 'Renew' });
                    try {
                        await confirmBtn.waitFor({ state: 'visible', timeout: 3000 });
                    } catch (e) { }

                    if (await confirmBtn.isVisible()) {
                        console.log('   >> 直接点击模态框中的 Renew 确认按钮...');
                        await confirmBtn.click();

                        try {
                            const startVerifyTime = Date.now();
                            while (Date.now() - startVerifyTime < 5000) {
                                // 检查 URL 或页面中的未到期提示 (如: You can't renew your server yet...)
                                const currentUrl = page.url();
                                const notTimeLoc = page.getByText("You can't renew your server yet");
                                const isNotTime = currentUrl.includes('renew-error') || await notTimeLoc.isVisible().catch(() => false);

                                if (isNotTime) {
                                    let dateStr = 'Unknown Date';

                                    // 1. 尝试从页面红色警告框获取文本
                                    try {
                                        if (await notTimeLoc.first().isVisible({ timeout: 1000 })) {
                                            const text = await notTimeLoc.first().innerText();
                                            const match = text.match(/as of\s+([^\(\n\r]+)/i);
                                            if (match) dateStr = match[1].trim();
                                        }
                                    } catch (e) { }

                                    // 2. 如果页面没提取到，从 URL 参数提取 (把 + 转为空格)
                                    if (dateStr === 'Unknown Date' && currentUrl.includes('renew-error')) {
                                        try {
                                            const rawUrlText = currentUrl.replace(/\+/g, ' ');
                                            const decodedUrl = decodeURIComponent(rawUrlText);
                                            const matchUrl = decodedUrl.match(/as of\s+([^\(\n\r&]+)/i);
                                            if (matchUrl) dateStr = matchUrl[1].trim();
                                        } catch (e) { }
                                    }

                                    console.log(`   >> ⏳ 暂无法续期。下次可用时间: ${dateStr}`);

                                    // 截图证明
                                    const photoDir = path.join(process.cwd(), 'screenshots');
                                    if (!fs.existsSync(photoDir)) fs.mkdirSync(photoDir, { recursive: true });
                                    const safeUser = user.username.replace(/[^a-z0-9]/gi, '_');
                                    const skipShotPath = path.join(photoDir, `${safeUser}_skip.png`);
                                    try { await page.screenshot({ path: skipShotPath, fullPage: true }); } catch (e) { }

                                    await sendTelegramMessage(`⏳ *暂无法续期 (跳过)*\n用户: ${user.username}\n原因: 还没到时间\n下次可用: ${dateStr}`, skipShotPath);

                                    renewSuccess = true; // 标记完成，跳出重试
                                    try {
                                        const closeBtn = modal.getByRole('button', { name: 'Close' });
                                        if (await closeBtn.isVisible()) await closeBtn.click();
                                    } catch (e) { }
                                    break;
                                }

                                // 检查是否有验证码错误提示
                                if (await page.getByText('Please complete the captcha to continue').isVisible().catch(() => false)) {
                                    console.log('   >> ⚠️ 检测到错误: "Please complete the captcha". 需要进行 Turnstile 验证.');
                                    hasCaptchaError = true;
                                    break;
                                }

                                await page.waitForTimeout(300);
                            }
                        } catch (e) { }

                        if (renewSuccess) break; // 还没到时间，直接结束当前用户

                        if (hasCaptchaError) {
                            console.error('   >> ❌ 续期操作被网站验证码拦截。不会模拟点击或重复提交。');
                            const captchaShot = await saveScreenshot(
                                page,
                                `user_${i + 1}_renew_captcha.png`
                            );
                            await sendTelegramMessage(
                                `续期未完成。账号编号: ${i + 1}。原因: 网站要求完成验证码，自动流程已停止。`,
                                captchaShot
                            );
                            break;
                        }

                        // F. 检查成功 (模态框消失)
                        await page.waitForTimeout(2000);
                        if (!await modal.isVisible()) {
                            console.log('   >> ✅ Modal closed. Renew successful!');

                            // 截图成功状态
                            const photoDir = path.join(process.cwd(), 'screenshots');
                            if (!fs.existsSync(photoDir)) fs.mkdirSync(photoDir, { recursive: true });
                            const safeUser = user.username.replace(/[^a-z0-9]/gi, '_');
                            const successShotPath = path.join(photoDir, `${safeUser}_success.png`);
                            try { await page.screenshot({ path: successShotPath, fullPage: true }); } catch (e) { }

                            await sendTelegramMessage(`✅ *续期成功*\n用户: ${user.username}\n状态: 服务器已成功续期！`, successShotPath);
                            renewSuccess = true;
                            break;
                        } else {
                            console.error('   >> ⚠️ 模态框仍打开，续期结果无法确认；停止自动重试以避免重复提交。');
                            const unknownShot = await saveScreenshot(
                                page,
                                `user_${i + 1}_renew_unknown.png`
                            );
                            await sendTelegramMessage(
                                `续期结果无法确认。账号编号: ${i + 1}。模态框仍然打开，自动流程已停止。`,
                                unknownShot
                            );
                            break;
                        }
                    } else {
                        console.error('   >> 未找到模态框内的确认按钮，停止本次续期。');
                        const modalShot = await saveScreenshot(
                            page,
                            `user_${i + 1}_renew_modal_missing.png`
                        );
                        await sendTelegramMessage(
                            `续期未执行。账号编号: ${i + 1}。未找到续期确认按钮。`,
                            modalShot
                        );
                        break;
                    }

                } else {
                    console.log('未找到 Renew 按钮 (服务器可能已续期或页面加载错误)。');
                    break;
                }
            }
        } catch (err) {
            console.error(`Error processing user:`, err);
        }

        // Snapshot before handling next user
        // In GitHub Actions, we save to 'screenshots' dir
        const photoDir = path.join(process.cwd(), 'screenshots');
        if (!fs.existsSync(photoDir)) fs.mkdirSync(photoDir, { recursive: true });
        // 使用不包含账号信息的编号作为文件名 (避免公开 Artifact 暴露真实邮箱)
        const screenshotPath = path.join(photoDir, `user_${i + 1}.png`);
        try {
            await page.screenshot({ path: screenshotPath, fullPage: true });
            console.log(`截图已保存至: ${screenshotPath}`);
        } catch (e) {
            console.log('截图失败:', e.message);
        }

        console.log(`用户处理完成\n`);
    }

    console.log('完成。');
    await browser.close();
    process.exit(0);
})();
