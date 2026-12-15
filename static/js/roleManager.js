export class RoleManager {
  constructor({ onThemeChange } = {}) {
    this.role = 'citizen';
    this.theme = localStorage.getItem('ff_citizen_theme') === 'dark' ? 'dark' : 'light';
    this.onThemeChange = onThemeChange;
  }

  init() {
    this.themeBtn = document.getElementById('btn-theme-toggle');
    if (this.themeBtn) {
      this.themeBtn.addEventListener('click', () =>
        this.setTheme(this.theme === 'dark' ? 'light' : 'dark')
      );
    }
    this.applyTheme(false);
  }

  setTheme(theme) {
    this.theme = theme === 'dark' ? 'dark' : 'light';
    localStorage.setItem('ff_citizen_theme', this.theme);
    this.applyTheme(true);
  }

  applyTheme(notify) {
    document.documentElement.dataset.theme = this.theme;
    if (this.themeBtn) {
      this.themeBtn.textContent = this.theme === 'dark' ? '☀️' : '🌙';
    }
    if (notify && this.onThemeChange) this.onThemeChange(this.theme);
  }
}
