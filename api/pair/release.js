// Direct route for Vercel's /api/pair/release path.
// Reuse the main pairing handler, which detects the release URL and
// forwards the request to the panel's release endpoint.
module.exports = require('../pair');
