import { api, RequestError } from '../../lib/api';
import { getDevMode, hasSession, logout, setDevMode, wxLogin } from '../../lib/auth';
import { clearMediaCache } from '../../lib/mediaCache';
import type { NativeAccountResponse, SettingsResponse } from '../../lib/types';
import { resetUploadState } from '../../lib/uploader';

Page({
  data: {
    errorMsg: '',
    errorRid: '',
    settings: null as SettingsResponse | null,
    account: null as NativeAccountResponse | null,
    stageIdx: 0,
    expiresSoon: false,
    devMode: false,
    showDevSwitch: false,
    wechatBusy: false,
  },

  onLoad() {
    if (!hasSession()) {
      wx.reLaunch({ url: '/pages/login/login' });
      return;
    }
    const devMode = getDevMode();
    this.setData({ devMode, showDevSwitch: devMode });
    void this.loadAll();
  },

  async loadAll() {
    const self = this as unknown as { _loadSeq?: number };
    const seq = (self._loadSeq ?? 0) + 1;
    self._loadSeq = seq;
    this.setData({ errorMsg: '', errorRid: '' });
    try {
      const [settings, account] = await Promise.all([
        api.settings(),
        api.account().catch(() => null),
      ]);
      if (self._loadSeq !== seq) return;
      const stageIdx = Math.max(0, settings.stages.indexOf(settings.grade));
      const expiresAt = account?.inviteExpires ?? settings.inviteExpires;
      const expMs = expiresAt && expiresAt !== 'none' ? Date.parse(expiresAt) : NaN;
      const expiresSoon = Number.isFinite(expMs) && expMs - Date.now() < 7 * 86400_000;
      const devMode = getDevMode();
      this.setData({
        settings,
        account,
        stageIdx,
        expiresSoon,
        showDevSwitch: Boolean(settings.debugEligible || devMode),
      });
    } catch (caught) {
      if (self._loadSeq !== seq) return;
      this.setData({
        errorMsg: caught instanceof Error ? caught.message : '加载设置失败',
        errorRid: caught instanceof RequestError && caught.requestId ? caught.requestId : '',
      });
    }
  },

  onReload() {
    void this.loadAll();
  },

  async onStageChange(e: WechatMiniprogram.PickerChange) {
    const s = this.data.settings;
    if (!s) return;
    const idx = Number(e.detail.value) || 0;
    const grade = s.stages[idx];
    if (!grade) return;
    try {
      await api.grade(grade);
      wx.showToast({ title: '学段已更新', icon: 'success' });
      await this.loadAll();
    } catch (caught) {
      wx.showToast({ title: caught instanceof Error ? caught.message : '没保存成功', icon: 'none' });
    }
  },

  onOpenPrivacy() {
    const wxApi = wx as unknown as { openPrivacyContract?: (opts?: { fail?: () => void }) => void };
    if (typeof wxApi.openPrivacyContract === 'function') {
      wxApi.openPrivacyContract({
        fail: () => wx.showToast({ title: '暂时打不开隐私协议', icon: 'none' }),
      });
    } else {
      wx.showToast({ title: '请升级微信查看隐私协议', icon: 'none' });
    }
  },

  onVersionTap() {
    if (this.data.showDevSwitch) return;
    const self = this as unknown as { _tapStart?: number; _tapCount?: number };
    const now = Date.now();
    if (!self._tapStart || now - self._tapStart > 3000) {
      self._tapStart = now;
      self._tapCount = 1;
      return;
    }
    self._tapCount = (self._tapCount ?? 0) + 1;
    if (self._tapCount >= 5) {
      self._tapCount = 0;
      this.setData({ showDevSwitch: true });
      wx.showToast({ title: '已解锁开发者模式开关', icon: 'none' });
    }
  },

  onToggleDevMode(e: WechatMiniprogram.SwitchChange) {
    const next = Boolean(e.detail.value);
    setDevMode(next);
    this.setData({ devMode: next });
    wx.showToast({ title: next ? '已开启开发者模式' : '已关闭开发者模式', icon: 'none' });
  },

  onCopyInviteCode() {
    const code = this.data.account?.inviteCode;
    if (!code) return;
    wx.setClipboardData({
      data: code,
      success: () => wx.showToast({ title: '已复制邀请码', icon: 'success' }),
    });
  },

  async onToggleWechatBind() {
    const acc = this.data.account;
    if (!acc || this.data.wechatBusy) return;
    if (acc.wechatBound) {
      wx.showModal({
        title: '解绑微信登录？',
        content: '将解除本账号已绑定的全部微信免密登录。解绑后下次打开需要重新输入邀请码，学习记录不会丢失。',
        confirmText: '解绑',
        confirmColor: '#d7282f',
        success: async res => {
          if (!res.confirm) return;
          this.setData({ wechatBusy: true });
          try {
            await api.unbindWechat();
            await this.loadAll();
            wx.showToast({ title: '已解绑', icon: 'success' });
          } catch (caught) {
            wx.showToast({ title: caught instanceof Error ? caught.message : '解绑失败', icon: 'none' });
          } finally {
            this.setData({ wechatBusy: false });
          }
        },
      });
      return;
    }

    this.setData({ wechatBusy: true });
    try {
      const jsCode = await wxLogin();
      await api.bindCurrentWechat(jsCode);
      await this.loadAll();
      wx.showToast({ title: '绑定成功', icon: 'success' });
    } catch (caught) {
      wx.showToast({ title: caught instanceof Error ? caught.message : '绑定失败', icon: 'none' });
    } finally {
      this.setData({ wechatBusy: false });
    }
  },

  onLogout() {
    wx.showModal({
      title: '退出登录？',
      content: '仅退出本机登录状态，错题和学习记录都保留在服务器。',
      confirmText: '退出',
      confirmColor: '#d7282f',
      success: async res => {
        if (!res.confirm) return;
        resetUploadState();
        clearMediaCache();
        await logout();
        wx.reLaunch({ url: '/pages/login/login?logout=1' });
      },
    });
  },
});
