'use strict';

/** 歌词路由：统一入口，按曲目所属音源分发（含客户端登录态） */

const express = require('express');
const { asyncRoute } = require('../http/wrap');
const { readLoginContext } = require('../http/login-ctx');

function createLyricRoutes({ sdk, store }) {
  const router = express.Router();

  router.get(
    '/lyric',
    asyncRoute(async (req, res) => {
      const uid = String(req.query.uid || '');
      const ctx = readLoginContext(req, store);
      res.json(await sdk.lyric(uid, ctx));
    })
  );

  return router;
}

module.exports = { createLyricRoutes };
