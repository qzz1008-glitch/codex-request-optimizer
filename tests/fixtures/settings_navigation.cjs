// Standalone settings tests load selected functions from app.js without booting the relay UI.
module.exports=async function settingsNavigation(page,source) {
  const start=source.indexOf('function bindSettingsNavigation(');
  const end=source.indexOf('function cancelSettingsLoad(',start);
  if(start<0||end<0)throw new Error('Missing settings navigation');
  await page.addScriptTag({content:source.slice(start,end)+'bindSettingsNavigation(document.getElementById("settings-dialog"));'});
  return name=>page.locator(`.settings-nav [data-panel="${name}-settings"]`).click();
};
