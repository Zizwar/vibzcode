// VibzCode Admin - AI Models Registry Manager Module
window.Vibz = window.Vibz || {};

Vibz.adminModels = {
  showModelsModal: false,
  registryModels: [],
  defaultRegistryModel: null,
  loadingModels: false,
  syncingModels: false,
  newModelForm: {
    id: '',
    name: '',
    engine: 'agy',
    effort: 'low',
    description: '',
    isDefault: false
  },

  async fetchRegistryModels() {
    this.loadingModels = true;
    try {
      const res = await fetch('/api/models');
      const data = await res.json();
      if (res.ok && data.success) {
        this.registryModels = data.models || [];
        this.defaultRegistryModel = data.defaultModel || null;
      }
    } catch (e) {
      console.error('Failed to fetch models registry:', e);
    } finally {
      this.loadingModels = false;
    }
  },

  openModelsModal() {
    this.showSideDrawer = false;
    this.showModelsModal = true;
    this.fetchRegistryModels();
  },

  async addRegistryModel() {
    const id = (this.newModelForm.id || '').trim();
    if (!id) {
      this.showToast(this.currentLang === 'ar' ? 'يرجى إدخال معرف الموديل' : 'Model ID is required', 'warning');
      return;
    }
    try {
      const res = await fetch('/api/admin/models', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': this.adminToken
        },
        body: JSON.stringify(this.newModelForm)
      });
      const data = await res.json();
      if (res.ok && data.success) {
        this.registryModels = data.models || [];
        this.defaultRegistryModel = data.defaultModel || null;
        this.newModelForm = { id: '', name: '', engine: 'agy', effort: 'low', description: '', isDefault: false };
        this.showToast(this.currentLang === 'ar' ? 'تمت إضافة الموديل بنجاح' : 'Model added successfully', 'success');
      } else {
        this.showToast(data.error || 'Error', 'error');
      }
    } catch (e) {
      this.showToast(e.message, 'error');
    }
  },

  async setDefaultRegistryModel(id) {
    try {
      const res = await fetch('/api/admin/models/default', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': this.adminToken
        },
        body: JSON.stringify({ id })
      });
      const data = await res.json();
      if (res.ok && data.success) {
        this.registryModels = data.models || [];
        this.defaultRegistryModel = data.defaultModel || null;
        this.showToast(
          this.currentLang === 'ar' ? `تم تعيين ${id} كموديل افتراضي` : `Default model set to ${id}`,
          'success'
        );
      } else {
        this.showToast(data.error || 'Error', 'error');
      }
    } catch (e) {
      this.showToast(e.message, 'error');
    }
  },

  async deleteRegistryModel(id) {
    const msg = this.currentLang === 'ar' ? `هل تريد حذف الموديل "${id}"؟` : `Delete model "${id}"?`;
    if (!confirm(msg)) return;
    try {
      const res = await fetch(`/api/admin/models/${encodeURIComponent(id)}`, {
        method: 'DELETE',
        headers: { 'Authorization': this.adminToken }
      });
      const data = await res.json();
      if (res.ok && data.success) {
        this.registryModels = data.models || [];
        this.defaultRegistryModel = data.defaultModel || null;
        this.showToast(this.currentLang === 'ar' ? 'تم حذف الموديل' : 'Model deleted', 'info');
      } else {
        this.showToast(data.error || 'Error', 'error');
      }
    } catch (e) {
      this.showToast(e.message, 'error');
    }
  },

  async syncModelsFromCli() {
    this.syncingModels = true;
    try {
      const res = await fetch('/api/admin/models/sync', {
        method: 'POST',
        headers: { 'Authorization': this.adminToken }
      });
      const data = await res.json();
      if (res.ok && data.success) {
        this.registryModels = data.models || [];
        this.defaultRegistryModel = data.defaultModel || null;
        const msg = this.currentLang === 'ar'
          ? `تمت المزامنة: ${data.discoveredCount} موديل متاح (${data.addedCount} جديد)`
          : `Synced: ${data.discoveredCount} models discovered (${data.addedCount} new)`;
        this.showToast(msg, 'success');
      } else {
        this.showToast(data.error || 'Sync failed', 'error');
      }
    } catch (e) {
      this.showToast(e.message, 'error');
    } finally {
      this.syncingModels = false;
    }
  }
};
