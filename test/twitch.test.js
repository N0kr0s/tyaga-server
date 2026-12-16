const test = require('node:test');
const assert = require('node:assert/strict');

const {
    createAuthorizeUrl,
    generateState,
    hashState
} = require('../src/services/twitch');

test('Twitch state is cryptographically random and hashable', () => {
    const first = generateState();
    const second = generateState();

    assert.match(first, /^[0-9a-f]{64}$/);
    assert.match(second, /^[0-9a-f]{64}$/);
    assert.notEqual(first, second);
    assert.match(hashState(first), /^[0-9a-f]{64}$/);
    assert.equal(hashState(first), hashState(first));
    assert.notEqual(hashState(first), first);
});

test('Twitch authorize URL uses code flow without unnecessary scopes', () => {
    const oldClientId = process.env.TWITCH_CLIENT_ID;
    const oldClientSecret = process.env.TWITCH_CLIENT_SECRET;
    const oldRedirectUri = process.env.TWITCH_REDIRECT_URI;

    process.env.TWITCH_CLIENT_ID = 'test-client-id';
    process.env.TWITCH_CLIENT_SECRET = 'test-client-secret';
    process.env.TWITCH_REDIRECT_URI =
        'https://auth.tyaga-game.ru/twitch/callback';

    try {
        const url = new URL(createAuthorizeUrl('a'.repeat(64)));

        assert.equal(url.origin, 'https://id.twitch.tv');
        assert.equal(url.pathname, '/oauth2/authorize');
        assert.equal(url.searchParams.get('client_id'), 'test-client-id');
        assert.equal(
            url.searchParams.get('redirect_uri'),
            'https://auth.tyaga-game.ru/twitch/callback'
        );
        assert.equal(url.searchParams.get('response_type'), 'code');
        assert.equal(url.searchParams.get('state'), 'a'.repeat(64));
        assert.equal(url.searchParams.has('scope'), false);
    } finally {
        if (oldClientId === undefined) {
            delete process.env.TWITCH_CLIENT_ID;
        } else {
            process.env.TWITCH_CLIENT_ID = oldClientId;
        }

        if (oldRedirectUri === undefined) {
            delete process.env.TWITCH_REDIRECT_URI;
        } else {
            process.env.TWITCH_REDIRECT_URI = oldRedirectUri;
        }

        if (oldClientSecret === undefined) {
            delete process.env.TWITCH_CLIENT_SECRET;
        } else {
            process.env.TWITCH_CLIENT_SECRET = oldClientSecret;
        }
    }
});
