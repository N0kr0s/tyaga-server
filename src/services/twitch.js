const crypto = require('crypto');

const TWITCH_AUTHORIZE_URL = 'https://id.twitch.tv/oauth2/authorize';
const TWITCH_TOKEN_URL = 'https://id.twitch.tv/oauth2/token';
const TWITCH_VALIDATE_URL = 'https://id.twitch.tv/oauth2/validate';
const TWITCH_USERS_URL = 'https://api.twitch.tv/helix/users';

function getConfig() {
    const clientId = process.env.TWITCH_CLIENT_ID;
    const clientSecret = process.env.TWITCH_CLIENT_SECRET;
    const redirectUri = (
        process.env.TWITCH_REDIRECT_URI ||
        'https://auth.tyaga-game.ru/twitch/callback'
    );

    if (!clientId || !clientSecret || !redirectUri) {
        throw new Error('Twitch OAuth is not configured');
    }

    return { clientId, clientSecret, redirectUri };
}

function generateState() {
    return crypto.randomBytes(32).toString('hex');
}

function hashState(state) {
    return crypto
        .createHash('sha256')
        .update(state)
        .digest('hex');
}

function createAuthorizeUrl(state) {
    const { clientId, redirectUri } = getConfig();
    const url = new URL(TWITCH_AUTHORIZE_URL);

    url.searchParams.set('client_id', clientId);
    url.searchParams.set('redirect_uri', redirectUri);
    url.searchParams.set('response_type', 'code');
    url.searchParams.set('state', state);

    return url.toString();
}

async function exchangeCode(code) {
    const { clientId, clientSecret, redirectUri } = getConfig();
    const body = new URLSearchParams({
        client_id: clientId,
        client_secret: clientSecret,
        code,
        grant_type: 'authorization_code',
        redirect_uri: redirectUri
    });

    const response = await fetch(TWITCH_TOKEN_URL, {
        method: 'POST',
        headers: {
            'Content-Type': 'application/x-www-form-urlencoded'
        },
        body,
        signal: AbortSignal.timeout(15000)
    });

    if (!response.ok) {
        throw new Error('Twitch token exchange failed');
    }

    const data = await response.json();

    if (
        typeof data.access_token !== 'string' ||
        data.access_token.length === 0
    ) {
        throw new Error('Twitch token missing');
    }

    return data.access_token;
}

async function validateToken(accessToken) {
    const response = await fetch(TWITCH_VALIDATE_URL, {
        headers: {
            Authorization: `OAuth ${accessToken}`
        },
        signal: AbortSignal.timeout(15000)
    });

    if (!response.ok) {
        throw new Error('Twitch token validation failed');
    }

    return response.json();
}

async function getUser(accessToken) {
    const { clientId } = getConfig();
    const response = await fetch(TWITCH_USERS_URL, {
        headers: {
            Authorization: `Bearer ${accessToken}`,
            'Client-Id': clientId
        },
        signal: AbortSignal.timeout(15000)
    });

    if (!response.ok) {
        throw new Error('Twitch user request failed');
    }

    const data = await response.json();
    const user = Array.isArray(data.data) ? data.data[0] : null;

    if (
        !user ||
        typeof user.id !== 'string' ||
        !/^[0-9]+$/.test(user.id) ||
        typeof user.login !== 'string' ||
        typeof user.display_name !== 'string' ||
        typeof user.profile_image_url !== 'string'
    ) {
        throw new Error('Invalid Twitch user response');
    }

    return {
        id: user.id,
        login: user.login,
        displayName: user.display_name,
        profileImageUrl: user.profile_image_url
    };
}

async function authenticateCode(code) {
    if (typeof code !== 'string' || code.length === 0) {
        throw new Error('Twitch authorization code missing');
    }

    const accessToken = await exchangeCode(code);
    const tokenInfo = await validateToken(accessToken);
    const user = await getUser(accessToken);

    if (
        tokenInfo.user_id !== user.id ||
        tokenInfo.client_id !== getConfig().clientId
    ) {
        throw new Error('Twitch token user mismatch');
    }

    return user;
}

module.exports = {
    authenticateCode,
    createAuthorizeUrl,
    generateState,
    hashState
};
