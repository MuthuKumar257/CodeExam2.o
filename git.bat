
@echo off
title CodeExam Git Push
color 0A

echo.
echo [1/3] Adding files...
git add .
if errorlevel 1 goto error

:: Commit changes
echo.
echo [2/3] Committing...
git commit -m "codeexam"
if errorlevel 1 goto error

:: Push to GitHub
echo.
echo [3/3] Pushing to GitHub...
git push
if errorlevel 1 goto error

echo.
echo ============================
echo       PUSH SUCCESSFUL!
echo ============================
pause
exit /b 0

:error
echo.
echo ERROR: Git operation failed!
pause
exit /b 1
