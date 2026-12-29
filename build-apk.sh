#!/usr/bin/env bash
set -euo pipefail

# الاستخدام:
#   ./build-apk.sh https://your-server.onrender.com
#   أو بدون وسيط لاستخدام القيمة الحالية من SERVER_URL (أو رابط افتراضي للتجربة)

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
SERVER_URL="${1:-${SERVER_URL:-https://alothmaniyoun-chat.onrender.com}}"
SERVER_URL="${SERVER_URL%/}"

OUT_APK="${2:-${ROOT_DIR}/alothmaniyoun-2.0.apk}"
ANDROID_HOME="${ANDROID_HOME:-/opt/android-sdk}"
BUILD_TOOLS="${ANDROID_HOME}/build-tools/35.0.0"
PLATFORM_JAR="${ANDROID_HOME}/platforms/android-35/android.jar"
WORK_DIR="${ROOT_DIR}/android/.build"
KEYSTORE="${ROOT_DIR}/android/alothmaniyoun.jks"
KEY_ALIAS="alothmaniyoun"
KEY_PASS="alothmaniyoun2026"

echo "=================================================="
echo "  بناء تطبيق العثمانيون v2.0 (APK)"
echo "  الخادم المدمج: ${SERVER_URL}"
echo "  المخرج:        ${OUT_APK}"
echo "=================================================="

rm -rf "${WORK_DIR}"
mkdir -p "${WORK_DIR}/gen" "${WORK_DIR}/classes" "${WORK_DIR}/dex" "${WORK_DIR}/compiled_res" "${ROOT_DIR}/android/assets/www"

# 1) مزامنة ملفات الواجهة وحقن عنوان الخادم المدمج داخل APK
rm -rf "${ROOT_DIR}/android/assets/www/"*
cp -r "${ROOT_DIR}/web/"* "${ROOT_DIR}/android/assets/www/"
cat > "${ROOT_DIR}/android/assets/www/config.js" <<EOF
// تم حقن عنوان الخادم تلقائيًا أثناء بناء نسخة alothmaniyoun-2.0.apk
window.ALOTHMANIYOUN_CONFIG = {
  serverUrl: "${SERVER_URL}",
  appName: "العثمانيون",
  version: "2.0"
};
EOF

# 2) تجميع الموارد (aapt2)
"${BUILD_TOOLS}/aapt2" compile --dir "${ROOT_DIR}/android/res" -o "${WORK_DIR}/compiled_res/res.zip"
"${BUILD_TOOLS}/aapt2" link \
  -o "${WORK_DIR}/unsigned.apk" \
  -I "${PLATFORM_JAR}" \
  --manifest "${ROOT_DIR}/android/AndroidManifest.xml" \
  --java "${WORK_DIR}/gen" \
  -A "${ROOT_DIR}/android/assets" \
  --auto-add-overlay \
  "${WORK_DIR}/compiled_res/res.zip"

# 3) ترجمة كود Java
JAVA_FILES="$(find "${ROOT_DIR}/android/src" "${WORK_DIR}/gen" -name '*.java')"
javac -source 11 -target 11 -encoding UTF-8 \
  -cp "${PLATFORM_JAR}" \
  -d "${WORK_DIR}/classes" \
  ${JAVA_FILES}

# 4) تحويل bytecode إلى classes.dex عبر d8
CLASS_FILES="$(find "${WORK_DIR}/classes" -name '*.class')"
"${BUILD_TOOLS}/d8" --lib "${PLATFORM_JAR}" --min-api 24 --output "${WORK_DIR}/dex" ${CLASS_FILES}

# 5) إضافة classes.dex إلى APK غير الموقّع
(cd "${WORK_DIR}/dex" && zip -q -u "${WORK_DIR}/unsigned.apk" classes.dex)

# 6) محاذاة APK (zipalign)
"${BUILD_TOOLS}/zipalign" -f 4 "${WORK_DIR}/unsigned.apk" "${WORK_DIR}/aligned.apk"

# 7) إنشاء مفتاح توقيع ثابت إن لم يكن موجودًا (يسمح بتحديث التطبيق فوق النسخة السابقة بسلاسة!)
if [ ! -f "${KEYSTORE}" ]; then
  keytool -genkeypair -v \
    -keystore "${KEYSTORE}" \
    -storepass "${KEY_PASS}" \
    -keypass "${KEY_PASS}" \
    -alias "${KEY_ALIAS}" \
    -keyalg RSA \
    -keysize 2048 \
    -validity 10000 \
    -dname "CN=Alothmaniyoun Family Chat, OU=Family, O=Alothmaniyoun, C=SD" >/dev/null 2>&1
fi

# 8) توقيع APK عبر apksigner (v1 + v2 + v3)
"${BUILD_TOOLS}/apksigner" sign \
  --ks "${KEYSTORE}" \
  --ks-key-alias "${KEY_ALIAS}" \
  --ks-pass "pass:${KEY_PASS}" \
  --key-pass "pass:${KEY_PASS}" \
  --out "${OUT_APK}" \
  "${WORK_DIR}/aligned.apk"

# 9) التحقق من التوقيع
"${BUILD_TOOLS}/apksigner" verify --print-certs "${OUT_APK}" | head -n 4
ls -lh "${OUT_APK}"
echo "✅ تم بناء وتوقيع ${OUT_APK} بنجاح!"
