const db = require('../../db');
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
    const forceSync = req.query && (req.query.sync === 'true' || req.query.sync === '1');
    const result = await db.getDeploymentsWithSync({ token, forceSync });
    const tagsData = await deployService.getReleaseTags(token, forceSync).catch(() => null);
    const latestGit = tagsData ? (tagsData.latest || { frontend: tagsData.frontend?.[0], backend: tagsData.backend?.[0] }) : null;

    res.setHeader('Content-Type', 'application/json');
    res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');

    const format = req.query && req.query.format;
    if (format === 'db' || format === 'array') {
      return res.status(200).json(result.data);
    }

    return res.status(200).json({
      ...result,
      latest_git: latestGit
    });
  } catch (err) {
    res.setHeader('Content-Type', 'application/json');
    return res.status(500).json({ success: false, error: err.message });
  }
};
