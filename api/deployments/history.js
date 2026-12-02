const db = require('../../db');

module.exports = async (req, res) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');

  if (req.method === 'OPTIONS') {
    return res.status(204).end();
  }

  try {
    const client = req.query && req.query.client;
    const history = await db.getDeploymentHistory(client);
    const cfLower = (client || 'all').toLowerCase();
    const historySource = cfLower === 'stage' ? 'database' : (cfLower === 'all' ? 'workflow+stage-db' : 'workflow');

    res.setHeader('Content-Type', 'application/json');
    res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');

    return res.status(200).json({
      success: true,
      db_type: db.getActiveDbType(),
      source: historySource,
      count: history ? history.length : 0,
      data: history || []
    });
  } catch (err) {
    res.setHeader('Content-Type', 'application/json');
    return res.status(500).json({ success: false, error: err.message });
  }
};
