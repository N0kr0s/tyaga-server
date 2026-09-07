require('dotenv').config();

const dns = require('dns');

dns.setDefaultResultOrder('ipv4first');

const path = require('path');
const fastifyCors = require('@fastify/cors');
const fastifyStatic = require('@fastify/static');

const fastify = require('fastify')({
    logger: true
});

const pool = require('./db');

const playerRoutes = require('./routes/players');
const skinsRoutes = require('./routes/skins');
const achievementRoutes = require('./routes/achievements');
const sessionRoutes = require('./routes/sessions');
const authRoutes = require('./routes/auth');
const deviceAuthRoutes = require('./routes/device-auth');

const { requireAuth } = require('./services/auth');

fastify.decorate('authenticate', requireAuth);

// ============================================================
// HEALTH
// ============================================================

fastify.get('/health', async (request, reply) => {
    try {
        await pool.query('SELECT 1');

        return {
            status: 'ok',
            database: true
        };
    } catch (error) {
        fastify.log.error(error);

        return reply.code(503).send({
            status: 'error',
            database: false
        });
    }
});

// ============================================================
// API ROUTES
// ============================================================

const allowedOrigins = new Set([
    'https://www.tyaga-game.ru',
    'https://tyaga-game.ru',
    'https://auth.tyaga-game.ru'
]);

fastify.register(fastifyCors, {
    origin: (origin, callback) => {
        callback(
            null,
            !origin || allowedOrigins.has(origin)
        );
    },
    methods: ['GET', 'HEAD', 'POST', 'OPTIONS'],
    allowedHeaders: ['Content-Type', 'Authorization']
});

fastify.register(playerRoutes);
fastify.register(skinsRoutes);
fastify.register(achievementRoutes);
fastify.register(sessionRoutes);
fastify.register(authRoutes);
fastify.register(deviceAuthRoutes);

// ============================================================
// AVATAR PROXY
// ============================================================

// t.me is unreachable from the VPS network; www.t.me serves the same files.
const AVATAR_UPSTREAM_BASE_URL = 'https://www.t.me';

fastify.get('/avatar/*', async (request, reply) => {
    const avatarPath = request.url.replace(/^\/avatar/, '');

    if (!avatarPath.startsWith('/i/userpic/')) {
        return reply.code(400).send({
            error: 'invalid_avatar_path'
        });
    }

    try {
        const upstreamUrl = new URL(
            avatarPath,
            AVATAR_UPSTREAM_BASE_URL
        );
        const response = await fetch(upstreamUrl, {
            headers: {
                accept: 'image/*'
            },
            signal: AbortSignal.timeout(15000)
        });

        if (!response.ok) {
            return reply.code(response.status).send({
                error: 'avatar_not_found'
            });
        }

        const buffer = await response.arrayBuffer();

        return reply
            .code(200)
            .header(
                'content-type',
                response.headers.get('content-type') || 'application/octet-stream'
            )
            .header('cache-control', 'public, max-age=86400')
            .header('access-control-allow-origin', '*')
            .send(Buffer.from(buffer));
    } catch (error) {
        fastify.log.error(error);

        return reply.code(502).send({ error: 'Avatar proxy failed' });
    }
});

// ============================================================
// STATIC FILES
// ============================================================

fastify.register(fastifyStatic, {
    root: path.join(__dirname, '../public')
});

// ============================================================
// HTML PAGES
// ============================================================

fastify.get('/', async (request, reply) => {
    return reply.sendFile('auth/index.html');
});

fastify.get('/telegram/app', async (request, reply) => {
    return reply.sendFile('telegram/app.html');
});

fastify.get('/telegram/app/', async (request, reply) => {
    return reply.sendFile('telegram/app.html');
});

fastify.get('/auth', async (request, reply) => {
    return reply.sendFile('auth/index.html');
});

fastify.get('/telegram', async (request, reply) => {
    return reply.sendFile('telegram/index.html');
});

// ============================================================
// START SERVER
// ============================================================

const start = async () => {
    const host = process.env.HOST || '127.0.0.1';
    const port = Number(process.env.PORT || 3000);

    if (!Number.isInteger(port) || port < 1 || port > 65535) {
        throw new Error(`Invalid PORT: ${process.env.PORT}`);
    }

    try {
        await fastify.listen({
            host,
            port
        });

        fastify.log.info(
            `TYAGA server listening on ${host}:${port}`
        );
    } catch (error) {
        fastify.log.error(error);
        process.exit(1);
    }
};

start();
