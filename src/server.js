require('dotenv').config();

const dns = require('dns');

dns.setDefaultResultOrder('ipv4first');

const path = require('path');
const fastifyCors = require('@fastify/cors');
const fastifyStatic = require('@fastify/static');

function buildApp(options={}) {
const fastify = require('fastify')({
    ajv: { customOptions: { removeAdditional: false } },
    logger: options.logger === false ? false : {
        redact: [
            'req.headers.authorization',
            'req.headers.x-tyaga-device',
            'req.query.code',
            'req.query.state',
            'req.query.error_description',
            'req.body.code',
            'req.body.client_secret',
            'req.body.access_token',
            'req.body.refresh_token',
            'merge_code'
        ]
    }
});

fastify.setErrorHandler((error,request,reply)=>{
 const status=error.statusCode||500;
 if(status>=500){request.log.error(error);return reply.code(500).send({error:'internal_error'});}
 return reply.code(status).send({error:status===409?error.message:'invalid_request'});
});
const pool = require('./db');

const playerRoutes = require('./routes/players');
const skinsRoutes = require('./routes/skins');
const achievementRoutes = require('./routes/achievements');
const sessionRoutes = require('./routes/sessions');
const authRoutes = require('./routes/auth');
const deviceAuthRoutes = require('./routes/device-auth');
const twitchAuthRoutes = require('./routes/twitch-auth');
const accountMergeRoutes = require('./routes/account-merge');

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
    allowedHeaders: ['Content-Type', 'Authorization','X-TYAGA-Device','X-TYAGA-Launch']
});

fastify.addHook('onRequest', async (request, reply) => {
    if(request.method === 'POST' && (/^\/players\/[^/]+\/achievements\//.test(request.url) || /^\/skins\/[^/]+\/requirements\//.test(request.url))) {
        return reply.code(403).send({error:'manual_grant_disabled'});
    }
});
fastify.register(require('./routes/shop'));
fastify.register(require('./routes/office'));
fastify.register(require('./routes/profile'));
fastify.register(playerRoutes);
fastify.register(skinsRoutes);
fastify.register(achievementRoutes);
fastify.register(sessionRoutes);
fastify.register(authRoutes);
fastify.register(deviceAuthRoutes);
fastify.register(twitchAuthRoutes);
fastify.register(accountMergeRoutes);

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

return fastify;
}
module.exports={buildApp};
if(require.main===module) {
 const fastify=buildApp();
 const port=Number(process.env.PORT||3000);
 if(!Number.isInteger(port)||port<1||port>65535)throw new Error('Invalid PORT');
 fastify.listen({host:process.env.HOST||'127.0.0.1',port}).catch(e=>{fastify.log.error(e);process.exitCode=1;});
}
