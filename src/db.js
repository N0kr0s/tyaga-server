const { Pool } = require('pg');

const pool = new Pool({
    host: process.env.DB_HOST,
    options: process.env.DB_OPTIONS,
    port: Number(process.env.DB_PORT),
    database: process.env.DB_NAME,
    user: process.env.DB_USER,
    password: process.env.DB_PASSWORD,
});

module.exports = pool;
