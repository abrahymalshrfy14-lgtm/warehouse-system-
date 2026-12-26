# مخازن بن يحيى

تطبيق مخزون عربي يعمل دون اتصال. تُخزّن الأصناف والحركات والمستخدمون محليًا في قاعدة IndexedDB على الجهاز؛ لا توجد مزامنة سحابية. استخدم «تنزيل نسخة» و«استيراد نسخة» لنقل البيانات يدويًا. حذف التطبيق أو مسح بياناته قد يحذف قاعدة البيانات المحلية.

## تنزيل APK للأندرويد

بعد كل تحديث لأي فرع، ينشئ GitHub Actions ملف APK تجريبيًا:

1. افتح تبويب **Actions** في المستودع واختر تشغيل **Android APK** المكتمل.
2. نزّل artifact باسم `warehouse-system-debug-apk` وفك ضغطه.
3. ثبّت `app-debug.apk` على هاتف Android. قد تحتاج إلى السماح بالتثبيت من هذا المصدر.

يمكن أيضًا تشغيل **Android APK** يدويًا من تبويب **Actions** عبر **Run workflow**.

## البناء محليًا

تحتاج إلى Node.js 22 أو أحدث وJDK 21 وAndroid SDK:

```sh
npm ci
npm run android:add
cd android
./gradlew assembleDebug
```

ينتج APK في `android/app/build/outputs/apk/debug/app-debug.apk`. عند تعديل ملفات الويب بعد إنشاء مشروع Android، نفّذ `npm run android:sync` قبل إعادة البناء.