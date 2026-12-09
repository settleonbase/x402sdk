/**
 * 离线迁移入口（框架 §7）。实现位于 src/endpoint/clLedgerMigrateV3Cli.ts，使打包闭包与本提交同源编译。
 * 用法与环境变量见该模块文件头注释。
 */
import { runClLedgerMigrateV3 } from '../src/endpoint/clLedgerMigrateV3Cli'

runClLedgerMigrateV3()
