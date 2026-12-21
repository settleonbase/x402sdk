'use strict'
// 判分纯函数：统计 id 相同且文本包含 text 的诊断行数。仅供判分，不是注入口。
function countDiag(rows, id, text) {
	return rows.filter((r) => r.id === id && r.text.includes(text)).length
}
module.exports = { countDiag }
