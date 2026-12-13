'use strict';

/**
 * Express 异步路由包装（HTTP 宿主专属）。
 *
 * SDK 只负责抛 AppError；把错误翻译成 HTTP 响应是宿主的事情，
 * 所以这个适配器放在 web/http 而不是 sdk/core。
 */

const { describeError } = require('../../sdk/core/errors');

/**
 * @param {(req: any, res: any) => Promise<any>} handler
 */
function asyncRoute(handler) {
  return (req, res) => {
    Promise.resolve(handler(req, res)).catch((err) => {
      const { message, code } = describeError(err);
      const status = Number.isInteger(err?.status) && err.status >= 400 ? err.status : 502;
      if (!res.headersSent) {
        res.status(status).json({
          error: err?.expose === false ? '服务内部错误' : message,
          code,
        });
      } else {
        res.destroy();
      }
    });
  };
}

module.exports = { asyncRoute };
