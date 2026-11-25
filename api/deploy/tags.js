const deployService = require('../../deploy-service');

module.exports = async (req, res) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');

  if (req.method === 'OPTIONS') {
    return res.status(204).end();
  }

  try {
    const token = process.env.GITHUB_TOKEN || '';
    const forceRefresh = req.query && (req.query.sync === 'true' || req.query.sync === '1');
    const tags = await deployService.getReleaseTags(token, forceRefresh);
    res.setHeader('Content-Type', 'application/json');
    res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
    return res.status(200).json({
      success: true,
      tags,
      latest: tags.latest || {
        frontend: tags.frontend?.[0] || 'v1.65.0',
        backend: tags.backend?.[0] || 'v2.47.3'
      }
    });
  } catch (err) {
    res.setHeader('Content-Type', 'application/json');
    return res.status(500).json({ success: false, error: err.message });
  }
};
