@echo off
title Power BI MCP Server Streamable HTTP

echo ==========================================
echo Power BI MCP Server
echo Streamable HTTP Endpoint: http://localhost:1189/mcp
echo ==========================================
echo.

powershell.exe -NoProfile -ExecutionPolicy Bypass -File "C:\Users\Kim\Documents\Codex\codex_build_mcp\powerbi-mcp-streamable-1189\run.ps1"

echo.
echo Server stopped.
pause
