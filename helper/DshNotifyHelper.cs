using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading;
using System.Web.Script.Serialization;
using System.Windows;
using System.Windows.Controls;
using System.Windows.Input;
using System.Windows.Media;
using System.Windows.Media.Animation;
using System.Windows.Media.Effects;
using System.Windows.Media.Imaging;
using System.Windows.Shapes;
using System.Windows.Threading;
using System.Runtime.InteropServices;
using Path = System.Windows.Shapes.Path;

namespace DshNotifyCards
{
    static class Native
    {
        [DllImport("user32.dll")] static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);
        [DllImport("user32.dll")] static extern bool IsIconic(IntPtr hWnd);
        [DllImport("user32.dll")] static extern bool IsWindow(IntPtr hWnd);
        [DllImport("user32.dll")] static extern bool SetForegroundWindow(IntPtr hWnd);
        [DllImport("user32.dll")] static extern IntPtr GetForegroundWindow();
        [DllImport("user32.dll")] static extern bool BringWindowToTop(IntPtr hWnd);
        [DllImport("user32.dll")] static extern bool AttachThreadInput(uint idAttach, uint idAttachTo, bool fAttach);
        [DllImport("kernel32.dll")] static extern uint GetCurrentThreadId();
        [DllImport("user32.dll")] static extern bool EnumWindows(EnumWindowsProc lpEnumFunc, IntPtr lParam);
        [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint processId);
        [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr hWnd);
        [DllImport("user32.dll")] static extern IntPtr GetWindow(IntPtr hWnd, uint command);
        [DllImport("user32.dll", CharSet = CharSet.Unicode)]
        static extern int GetClassName(IntPtr hWnd, StringBuilder className, int capacity);
        [DllImport("user32.dll", CharSet = CharSet.Unicode, EntryPoint = "GetWindowLongW")]
        static extern int GetWindowLong(IntPtr hWnd, int index);
        [DllImport("user32.dll", CharSet = CharSet.Unicode)]
        static extern int GetWindowTextLength(IntPtr hWnd);
        [DllImport("user32.dll", CharSet = CharSet.Unicode)]
        static extern int GetWindowText(IntPtr hWnd, StringBuilder text, int capacity);
        delegate bool EnumWindowsProc(IntPtr hWnd, IntPtr lParam);
        internal delegate void FocusDshHandler(int knownOwners);
        internal static FocusDshHandler FocusHook;

        // Pure candidate policy (also exercised without real windows by the
        // isolated native contract probe). DSH's transient windows can briefly
        // become the process's reported main-window handle, so only visible,
        // unowned, titled top-level windows that are not tool windows count.
        internal static bool IsFocusCandidate(bool visible, bool hasOwner, string title, bool toolWindow)
        {
            return visible && !hasOwner && !toolWindow && !string.IsNullOrWhiteSpace(title);
        }

        internal static IntPtr SelectSoleCandidate(IList<IntPtr> candidates)
        {
            return candidates != null && candidates.Count == 1 ? candidates[0] : IntPtr.Zero;
        }

        // When DSH is hidden to the tray its Electron main window is still a
        // top-level Chrome_WidgetWin_1 window, merely invisible. Keep that
        // distinct from a visible candidate so SelectFocusWindow can restore
        // it without ever guessing between several visible windows.
        internal static bool IsHiddenRestoreCandidate(bool visible, bool hasOwner, string title, bool toolWindow, string className)
        {
            return !visible && !hasOwner && !toolWindow && !string.IsNullOrWhiteSpace(title)
                && string.Equals(className, "Chrome_WidgetWin_1", StringComparison.Ordinal);
        }

        internal static IntPtr SelectFocusWindow(IList<IntPtr> visible, IList<IntPtr> hidden)
        {
            if (visible != null && visible.Count > 0) return SelectSoleCandidate(visible);
            return SelectSoleCandidate(hidden);
        }

        static string WindowTitle(IntPtr hWnd)
        {
            int length = GetWindowTextLength(hWnd);
            if (length <= 0) return "";
            StringBuilder text = new StringBuilder(length + 1);
            int copied = GetWindowText(hWnd, text, text.Capacity);
            return copied > 0 ? text.ToString() : "";
        }

        static string WindowClass(IntPtr hWnd)
        {
            StringBuilder value = new StringBuilder(256);
            int copied = GetClassName(hWnd, value, value.Capacity);
            return copied > 0 ? value.ToString(0, copied) : "";
        }

        static bool IsFocusCandidateWindow(IntPtr hWnd)
        {
            const uint GW_OWNER = 4;
            const int GWL_EXSTYLE = -20;
            const int WS_EX_TOOLWINDOW = 0x80;
            bool visible = IsWindowVisible(hWnd);
            bool hasOwner = GetWindow(hWnd, GW_OWNER) != IntPtr.Zero;
            bool toolWindow = (GetWindowLong(hWnd, GWL_EXSTYLE) & WS_EX_TOOLWINDOW) != 0;
            string title = visible && !hasOwner && !toolWindow ? WindowTitle(hWnd) : "";
            return IsFocusCandidate(visible, hasOwner, title, toolWindow);
        }

        static bool IsHiddenRestoreWindow(IntPtr hWnd)
        {
            const uint GW_OWNER = 4;
            const int GWL_EXSTYLE = -20;
            const int WS_EX_TOOLWINDOW = 0x80;
            bool visible = IsWindowVisible(hWnd);
            bool hasOwner = GetWindow(hWnd, GW_OWNER) != IntPtr.Zero;
            bool toolWindow = (GetWindowLong(hWnd, GWL_EXSTYLE) & WS_EX_TOOLWINDOW) != 0;
            if (visible || hasOwner || toolWindow) return false;
            return IsHiddenRestoreCandidate(false, hasOwner, WindowTitle(hWnd), toolWindow, WindowClass(hWnd));
        }

        static void LogFocus(string message)
        {
            try
            {
                string path = System.IO.Path.Combine(System.IO.Path.GetTempPath(), "dsh-notify-focus.log");
                FileInfo info = new FileInfo(path);
                if (info.Exists && info.Length > 1024 * 1024) File.Delete(path);
                File.AppendAllText(path, DateTime.Now.ToString("yyyy-MM-dd HH:mm:ss.fff") + " " + message + Environment.NewLine, Encoding.UTF8);
            }
            catch { }
        }

        public static void FocusDsh(int knownOwners)
        {
            try
            {
                // Test-only observation seam. Production leaves this null.
                FocusDshHandler hook = FocusHook;
                if (hook != null) { hook(knownOwners); return; }
                // Multiple reminder owners exist in separate DSH windows. The
                // helper cannot identify which HWND belongs to which owner
                // (the renderer API exposes no window identity), so it must
                // not guess by focusing the first process window. The owner
                // renderer still focuses its own window before opening.
                if (knownOwners > 1) { LogFocus("skip owners=" + knownOwners); return; }
                HashSet<uint> dshProcesses = new HashSet<uint>();
                Process[] list = Process.GetProcessesByName("DeepSeek Harness");
                try
                {
                    for (int i = 0; i < list.Length; i++)
                    {
                        try { dshProcesses.Add((uint)list[i].Id); } catch { }
                    }
                }
                finally
                {
                    for (int i = 0; i < list.Length; i++) { try { list[i].Dispose(); } catch { } }
                }
                if (dshProcesses.Count == 0) { LogFocus("no-process owners=" + knownOwners); return; }
                List<IntPtr> candidates = new List<IntPtr>();
                List<IntPtr> hidden = new List<IntPtr>();
                EnumWindowsProc visit = delegate(IntPtr hWnd, IntPtr lParam)
                {
                    uint processId;
                    GetWindowThreadProcessId(hWnd, out processId);
                    if (!dshProcesses.Contains(processId)) return true;
                    if (IsFocusCandidateWindow(hWnd)) candidates.Add(hWnd);
                    else if (IsHiddenRestoreWindow(hWnd)) hidden.Add(hWnd);
                    return true;
                };
                if (!EnumWindows(visit, IntPtr.Zero)) return;
                IntPtr found = SelectFocusWindow(candidates, hidden);
                if (found == IntPtr.Zero)
                {
                    LogFocus("no-candidate owners=" + knownOwners + " visible=" + candidates.Count + " hidden=" + hidden.Count);
                    return;
                }
                IntPtr previousForeground = GetForegroundWindow();
                bool wasVisible = IsWindowVisible(found);
                ForceForeground(found);
                LogFocus("owners=" + knownOwners + " visible=" + candidates.Count + " hidden=" + hidden.Count
                    + " restored=" + (wasVisible ? "visible" : "hidden") + " foreground=" + (GetForegroundWindow() == found));
                if (previousForeground != found) GuardFocus(found, knownOwners);
            }
            catch { }
        }

        static void ForceForeground(IntPtr found)
        {
            ShowWindow(found, IsIconic(found) ? 9 : 5);
            BringWindowToTop(found);
            bool foreground = SetForegroundWindow(found);
            if (!foreground || GetForegroundWindow() != found)
            {
                // A background/restored Electron window can be refused by
                // the foreground lock. Share the input queue briefly with
                // the current foreground thread, then retry while attached.
                uint foregroundPid;
                IntPtr foregroundWindow = GetForegroundWindow();
                uint foregroundThread = foregroundWindow == IntPtr.Zero ? 0 : GetWindowThreadProcessId(foregroundWindow, out foregroundPid);
                uint targetPid;
                uint targetThread = GetWindowThreadProcessId(found, out targetPid);
                uint currentThread = GetCurrentThreadId();
                bool attachedForeground = false;
                bool attachedTarget = false;
                try
                {
                    if (foregroundThread != 0 && foregroundThread != currentThread)
                        attachedForeground = AttachThreadInput(currentThread, foregroundThread, true);
                    if (targetThread != 0 && targetThread != currentThread && targetThread != foregroundThread)
                        attachedTarget = AttachThreadInput(currentThread, targetThread, true);
                    BringWindowToTop(found);
                    SetForegroundWindow(found);
                }
                finally
                {
                    if (attachedTarget) AttachThreadInput(currentThread, targetThread, false);
                    if (attachedForeground) AttachThreadInput(currentThread, foregroundThread, false);
                }
            }
        }

        static void GuardFocus(IntPtr found, int knownOwners)
        {
            if (found == IntPtr.Zero) return;
            ThreadPool.QueueUserWorkItem(delegate(object state)
            {
                try
                {
                    // Closing the helper window immediately after focusing DSH
                    // can let the window underneath (often Edge) reclaim the
                    // foreground after a short delay. Re-check for about one
                    // second and undo each delayed take-back.
                    int[] delays = { 120, 160, 200, 240, 300 };
                    int reasserted = 0;
                    for (int i = 0; i < delays.Length; i++)
                    {
                        Thread.Sleep(delays[i]);
                        if (!IsWindow(found)) return;
                        if (GetForegroundWindow() == found) continue;
                        ForceForeground(found);
                        reasserted++;
                        LogFocus("guard owners=" + knownOwners + " check=" + (i + 1)
                            + " foreground=" + (GetForegroundWindow() == found));
                    }
                    LogFocus("guard-done owners=" + knownOwners + " reasserts=" + reasserted
                        + " foreground=" + (GetForegroundWindow() == found));
                }
                catch { }
            });
        }
    }

    sealed class CardSpec
    {
        public string Id;
        public string Owner;
        public string Type;
        public string SessionId;
        public string Title;
        public string Eyebrow;
        public string Heading;
        public string Detail;
        public string ActionLabel;
        public bool Demo;
    }

    sealed class CardWindow
    {
        public const double CardWidth = 360;
        public const double CardHeight = 208;
        public const double BarHeight = 46;
        public const double Pad = 8;
        public readonly CardSpec Spec;
        public readonly Window Window;
        readonly Border card;
        readonly Grid expanded;
        readonly Grid collapsed;
        readonly HashSet<FrameworkElement> interactive = new HashSet<FrameworkElement>();
        DispatcherTimer timer;
        EventHandler tickHandler;
        RoutedEventHandler loadedHandler;
        EventHandler closedHandler;
        bool cleaned;
        bool pendingPulse;
        public bool Collapsed;
        public bool FoldManual;
        public bool Leaving;
        public double VisibleHeight { get { return Collapsed ? BarHeight : CardHeight; } }

        public CardWindow(CardSpec spec, bool autoCollapse)
        {
            Spec = spec;
            timer = new DispatcherTimer();
            timer.Interval = TimeSpan.FromSeconds(60);
            tickHandler = delegate
            {
                if (Controller.Instance != null && Controller.Instance.AutoCollapse && !Collapsed && !Leaving)
                    SetCollapsed(true, false);
            };
            timer.Tick += tickHandler;

            Window = new Window();
            Window.WindowStyle = WindowStyle.None;
            Window.AllowsTransparency = true;
            Window.Background = Brushes.Transparent;
            Window.ShowInTaskbar = false;
            Window.ShowActivated = false;
            Window.Topmost = true;
            Window.ResizeMode = ResizeMode.NoResize;
            Window.WindowStartupLocation = WindowStartupLocation.Manual;
            Window.Width = CardWidth + Pad * 2;
            Window.Height = CardHeight + Pad * 2;
            Window.Focusable = false;

            card = new Border();
            card.Width = CardWidth;
            card.Height = CardHeight;
            card.Margin = new Thickness(Pad);
            card.HorizontalAlignment = HorizontalAlignment.Left;
            card.VerticalAlignment = VerticalAlignment.Top;
            card.Cursor = Cursors.Hand;
            card.ClipToBounds = false;
            card.MouseLeftButtonUp += OnCardClicked;

            StyleCard();

            Grid layers = new Grid();
            expanded = BuildExpanded();
            collapsed = BuildCollapsed();
            collapsed.Visibility = Visibility.Collapsed;
            layers.Children.Add(expanded);
            layers.Children.Add(collapsed);
            if (spec.Type == "confirm") StartPulse();
            card.Child = layers;
            Window.Content = card;
            // A transparent, layered window does not reliably deliver the
            // bubbling mouse-up to the card Border when the pointer is over
            // unpainted Grid/StackPanel space or plain text. Tunnel the click
            // at the window instead, and leave interactive controls to their
            // own bubbling handlers.
            Window.PreviewMouseLeftButtonUp += OnWindowPreviewClick;

            loadedHandler = delegate
            {
                Window.Loaded -= loadedHandler;
                DoubleAnimation fade = new DoubleAnimation(0, 1, TimeSpan.FromMilliseconds(200));
                Window.BeginAnimation(UIElement.OpacityProperty, fade);
                if (spec.Type == "error") StartShake();
            };
            Window.Loaded += loadedHandler;
            closedHandler = delegate
            {
                if (Controller.Instance != null) Controller.Instance.OnWindowClosed(this);
            };
            Window.Closed += closedHandler;
            if (Controller.Instance == null || Controller.Instance.AutoCollapse) timer.Start();
        }

        // Stops the only strong root (the enabled dispatcher timer), detaches
        // window/input handlers and releases the visual tree. Safe to call on
        // every close path and from the OS Closed notification.
        public void Cleanup()
        {
            if (cleaned) return;
            cleaned = true;
            Leaving = true;
            try
            {
                if (timer != null)
                {
                    timer.Stop();
                    if (tickHandler != null) timer.Tick -= tickHandler;
                }
            }
            catch { }
            tickHandler = null;
            if (loadedHandler != null) Window.Loaded -= loadedHandler;
            loadedHandler = null;
            if (closedHandler != null) Window.Closed -= closedHandler;
            closedHandler = null;
            try { card.MouseLeftButtonUp -= OnCardClicked; } catch { }
            try { Window.PreviewMouseLeftButtonUp -= OnWindowPreviewClick; } catch { }
            interactive.Clear();
            try { Window.Content = null; } catch { }
            try { card.Child = null; } catch { }
        }

        void OnWindowPreviewClick(object sender, MouseButtonEventArgs e)
        {
            if (e.Handled || Leaving) return;
            DependencyObject d = e.OriginalSource as DependencyObject;
            while (d != null)
            {
                FrameworkElement fe = d as FrameworkElement;
                if (fe != null && interactive.Contains(fe)) return;
                if (ReferenceEquals(d, Window) || ReferenceEquals(d, card)) break;
                DependencyObject parent;
                try { parent = VisualTreeHelper.GetParent(d); }
                catch { parent = null; }
                if (parent == null)
                {
                    try { parent = LogicalTreeHelper.GetParent(d); }
                    catch { parent = null; }
                }
                d = parent;
            }
            Point p = e.GetPosition(card);
            if (p.X < 0 || p.Y < 0 || p.X > card.ActualWidth || p.Y > card.ActualHeight) return;
            e.Handled = true;
            OnCardClicked(card, e);
        }

        public void OnCardClicked(object sender, MouseButtonEventArgs e)
        {
            e.Handled = true;
            if (Leaving) return;
            Leaving = true;
            if (timer != null) timer.Stop();
            Controller.Instance.Primary(this);
        }

        public void ApplyPrefs(bool autoCollapse)
        {
            if (!autoCollapse)
            {
                timer.Stop();
                if (Collapsed && !FoldManual) Expand();
            }
            else if (!Collapsed && !Leaving)
            {
                timer.Stop();
                timer.Start();
            }
        }

        public void SetCollapsed(bool value, bool manual)
        {
            if (Leaving) return;
            Collapsed = value;
            FoldManual = value && manual;
            timer.Stop();
            if (value)
            {
                expanded.Visibility = Visibility.Collapsed;
                collapsed.Visibility = Visibility.Visible;
                card.Height = BarHeight;
                Window.Height = BarHeight + Pad * 2;
            }
            else
            {
                collapsed.Visibility = Visibility.Collapsed;
                expanded.Visibility = Visibility.Visible;
                card.Height = CardHeight;
                Window.Height = CardHeight + Pad * 2;
                if (Controller.Instance.AutoCollapse) timer.Start();
            }
            Controller.Instance.Reflow();
        }

        public void Expand()
        {
            if (Leaving) return;
            SetCollapsed(false, false);
        }

        void OnCollapseClicked(object sender, MouseButtonEventArgs e)
        {
            e.Handled = true;
            SetCollapsed(true, true);
        }

        void OnExpandClicked(object sender, MouseButtonEventArgs e)
        {
            e.Handled = true;
            Expand();
        }

        void OnCloseClicked(object sender, MouseButtonEventArgs e)
        {
            e.Handled = true;
            if (Leaving) return;
            Leaving = true;
            if (timer != null) timer.Stop();
            Controller.Instance.RemoveFromUser(this);
        }

        void OnPrimaryClicked(object sender, MouseButtonEventArgs e)
        {
            e.Handled = true;
            OnCardClicked(sender, e);
        }

        void OnPrimaryOrEnter(object sender, MouseButtonEventArgs e) { OnPrimaryClicked(sender, e); }

        static SolidColorBrush B(string hex)
        {
            Color c = (Color)ColorConverter.ConvertFromString(hex);
            SolidColorBrush b = new SolidColorBrush(c);
            b.Freeze();
            return b;
        }

        static LinearGradientBrush G(params object[] stops)
        {
            LinearGradientBrush b = new LinearGradientBrush();
            b.StartPoint = new Point(0, 0);
            b.EndPoint = new Point(1, 1);
            for (int i = 0; i + 1 < stops.Length; i += 2)
                b.GradientStops.Add(new GradientStop((Color)ColorConverter.ConvertFromString((string)stops[i]), Convert.ToDouble(stops[i + 1])));
            b.Freeze();
            return b;
        }

        void StyleCard()
        {
            DropShadowEffect shadow = new DropShadowEffect();
            shadow.Direction = 270;
            shadow.ShadowDepth = 4;
            shadow.BlurRadius = 22;
            shadow.Opacity = 0.32;
            shadow.RenderingBias = RenderingBias.Quality;
            card.Effect = shadow;
            if (Spec.Type == "done")
            {
                card.CornerRadius = new CornerRadius(18);
                card.Background = G("#F0FCF7", 0.0, "#E7FAF2", 0.55, "#FFFFFF", 1.0);
                card.BorderBrush = B("#59D6AC");
                card.BorderThickness = new Thickness(1);
                shadow.Color = Color.FromRgb(6, 95, 70);
            }
            else if (Spec.Type == "confirm")
            {
                card.CornerRadius = new CornerRadius(14);
                card.Background = G("#FFE8B6", 0.0, "#FFF6E3", 0.5, "#FFFDF8", 1.0);
                card.BorderBrush = B("#F2A51C");
                card.BorderThickness = new Thickness(1.4);
                shadow.Color = Color.FromRgb(146, 64, 14);
                shadow.Opacity = 0.4;
            }
            else
            {
                card.CornerRadius = new CornerRadius(8);
                card.Background = G("#FFE3E3", 0.0, "#FFF1F1", 0.55, "#FFFFFF", 1.0);
                card.BorderBrush = B("#E16868");
                card.BorderThickness = new Thickness(1, 1, 1, 1);
                shadow.Color = Color.FromRgb(127, 29, 29);
                shadow.Opacity = 0.33;
            }
        }

        static TextBlock Text(string value, double size, string color, bool bold)
        {
            TextBlock t = new TextBlock();
            t.Text = value ?? "";
            t.FontSize = size;
            t.Foreground = B(color);
            // Match DSH's own UI stack (dsh-client-ui-theme base.css); the first
            // installed fonts on Windows are Segoe UI and Microsoft YaHei.
            t.FontFamily = new FontFamily("Segoe UI, Microsoft YaHei, Helvetica Neue, Helvetica, Arial");
            t.FontWeight = bold ? FontWeights.SemiBold : FontWeights.Normal;
            t.TextTrimming = TextTrimming.CharacterEllipsis;
            t.VerticalAlignment = VerticalAlignment.Center;
            return t;
        }

        FrameworkElement Whale(double width, double height)
        {
            try
            {
                if (!string.IsNullOrEmpty(Controller.AssetPath) && File.Exists(Controller.AssetPath))
                {
                    string svg = File.ReadAllText(Controller.AssetPath);
                    // Match the path data attribute, not the d inside id="path".
                    Match m = Regex.Match(svg, "\\sd\\s*=\\s*\"([^\"]+)\"");
                    if (m.Success)
                    {
                        Geometry geo = Geometry.Parse(m.Groups[1].Value);
                        Path path = new Path();
                        path.Data = geo;
                        // The native DSH brand mark is monochrome (white on dark,
                        // ink on light), not the blue favicon colour.
                        path.Fill = B("#1F2328");
                        path.Stretch = Stretch.Uniform;
                        Viewbox vb = new Viewbox();
                        vb.Width = width;
                        vb.Height = height;
                        vb.Child = path;
                        return vb;
                    }
                }
            }
            catch { }
            TextBlock fb = Text("D", width * 0.95, "#4D6BFE", true);
            fb.Width = width;
            fb.TextAlignment = TextAlignment.Center;
            return fb;
        }

        FrameworkElement BrandWordmark()
        {
            try
            {
                string dir = System.IO.Path.GetDirectoryName(Controller.AssetPath);
                string brandPath = string.IsNullOrEmpty(dir) ? "" : System.IO.Path.Combine(dir, "dsh-brand-wordmark.png");
                if (File.Exists(brandPath))
                {
                    BitmapImage bmp = new BitmapImage();
                    bmp.BeginInit();
                    bmp.UriSource = new Uri(brandPath, UriKind.Absolute);
                    bmp.CacheOption = BitmapCacheOption.OnLoad;
                    bmp.EndInit();
                    bmp.Freeze();
                    Image img = new Image();
                    img.Source = bmp;
                    img.Height = 20;
                    img.Stretch = Stretch.Uniform;
                    img.HorizontalAlignment = HorizontalAlignment.Left;
                    img.VerticalAlignment = VerticalAlignment.Center;
                    img.SnapsToDevicePixels = true;
                    RenderOptions.SetBitmapScalingMode(img, BitmapScalingMode.HighQuality);
                    return img;
                }
            }
            catch { }
            StackPanel fallback = new StackPanel();
            fallback.Orientation = Orientation.Horizontal;
            fallback.VerticalAlignment = VerticalAlignment.Center;
            FrameworkElement whale = Whale(21, 16);
            whale.Margin = new Thickness(0, 0, 6, 0);
            fallback.Children.Add(whale);
            fallback.Children.Add(Text("DeepSeek Harness", 11.5, "#1F2328", true));
            return fallback;
        }

        FrameworkElement BadgeVisual()
        {
            Grid outer = new Grid();
            outer.Width = 48;
            outer.Height = 48;
            if (Spec.Type == "done")
            {
                Border circle = new Border();
                circle.Width = 40; circle.Height = 40;
                circle.CornerRadius = new CornerRadius(20);
                circle.Background = G("#34D399", 0.0, "#059669", 1.0);
                circle.HorizontalAlignment = HorizontalAlignment.Center;
                circle.VerticalAlignment = VerticalAlignment.Center;
                Path check = new Path();
                check.Data = Geometry.Parse("M 0,0 L 8,8 L 22,-8");
                check.Stroke = Brushes.White;
                check.StrokeThickness = 3.2;
                check.StrokeStartLineCap = PenLineCap.Round;
                check.StrokeEndLineCap = PenLineCap.Round;
                check.StrokeLineJoin = PenLineJoin.Round;
                check.HorizontalAlignment = HorizontalAlignment.Center;
                check.VerticalAlignment = VerticalAlignment.Center;
                check.Margin = new Thickness(0, 1, 0, 0);
                circle.Child = check;
                outer.Children.Add(circle);
            }
            else if (Spec.Type == "confirm")
            {
                Border ring = new Border();
                ring.Width = 42; ring.Height = 42;
                ring.CornerRadius = new CornerRadius(14);
                ring.BorderBrush = B("#F59E0B");
                ring.BorderThickness = new Thickness(2);
                ring.Opacity = 0.4;
                ring.HorizontalAlignment = HorizontalAlignment.Center;
                ring.VerticalAlignment = VerticalAlignment.Center;
                ScaleTransform st = new ScaleTransform(1, 1);
                ring.RenderTransformOrigin = new Point(0.5, 0.5);
                ring.RenderTransform = st;
                DoubleAnimation fade = new DoubleAnimation(0.55, 0.0, TimeSpan.FromMilliseconds(1300));
                fade.RepeatBehavior = RepeatBehavior.Forever;
                ring.BeginAnimation(UIElement.OpacityProperty, fade);
                DoubleAnimation grow = new DoubleAnimation(1.0, 1.32, TimeSpan.FromMilliseconds(1300));
                grow.RepeatBehavior = RepeatBehavior.Forever;
                st.BeginAnimation(ScaleTransform.ScaleXProperty, grow);
                st.BeginAnimation(ScaleTransform.ScaleYProperty, grow);
                outer.Children.Add(ring);
                Border box = new Border();
                box.Width = 40; box.Height = 40;
                box.CornerRadius = new CornerRadius(12);
                box.Background = G("#FDE68A", 0.0, "#F59E0B", 1.0);
                box.HorizontalAlignment = HorizontalAlignment.Center;
                box.VerticalAlignment = VerticalAlignment.Center;
                box.Child = Text("?", 24, "#3B2400", true);
                TextBlock q = (TextBlock)box.Child;
                q.HorizontalAlignment = HorizontalAlignment.Center;
                q.TextAlignment = TextAlignment.Center;
                outer.Children.Add(box);
            }
            else
            {
                Border box = new Border();
                box.Width = 40; box.Height = 40;
                box.CornerRadius = new CornerRadius(10);
                box.Background = B("#FEE2E2");
                box.HorizontalAlignment = HorizontalAlignment.Center;
                box.VerticalAlignment = VerticalAlignment.Center;
                Grid g = new Grid();
                Polygon tri = new Polygon();
                tri.Points = new PointCollection(new Point[] { new Point(20, 7), new Point(35, 31), new Point(5, 31) });
                tri.Fill = B("#DC2626");
                TextBlock ex = Text("!", 17, "#FFFFFF", true);
                ex.HorizontalAlignment = HorizontalAlignment.Center;
                ex.VerticalAlignment = VerticalAlignment.Center;
                ex.TextAlignment = TextAlignment.Center;
                ex.Margin = new Thickness(0, 8, 0, 0);
                g.Children.Add(tri);
                g.Children.Add(ex);
                box.Child = g;
                outer.Children.Add(box);
            }
            return outer;
        }

        Border ActionButton(string label, bool small)
        {
            Border b = new Border();
            b.CornerRadius = new CornerRadius(small ? 6 : 8);
            b.Padding = new Thickness(small ? 8 : 12, small ? 2 : 6, small ? 8 : 12, small ? 2 : 6);
            b.Cursor = Cursors.Hand;
            b.VerticalAlignment = VerticalAlignment.Center;
            if (Spec.Type == "done")
            {
                b.Background = B("#DDF7ED");
                b.BorderBrush = B("#9ADFC8");
                b.BorderThickness = new Thickness(1);
                b.Child = Text(label, small ? 11 : 12.5, "#065F46", true);
            }
            else if (Spec.Type == "confirm")
            {
                b.Background = G("#FBBF24", 0.0, "#F59E0B", 1.0);
                b.BorderBrush = B("#D97706");
                b.BorderThickness = new Thickness(1);
                b.Child = Text(label, small ? 11 : 12.5, "#3B2300", true);
            }
            else
            {
                b.Background = G("#EF4444", 0.0, "#DC2626", 1.0);
                b.BorderBrush = B("#B91C1C");
                b.BorderThickness = new Thickness(1);
                b.Child = Text(label, small ? 11 : 12.5, "#FFFFFF", true);
            }
            b.MouseLeftButtonUp += OnPrimaryOrEnter;
            interactive.Add(b);
            return b;
        }

        FrameworkElement MiniLink(string label, MouseButtonEventHandler handler)
        {
            TextBlock t = Text(label, 11, Spec.Type == "done" ? "#0B6B4F" : Spec.Type == "error" ? "#B91C1C" : "#7A4A05", false);
            t.Margin = new Thickness(4, 0, 4, 0);
            t.Cursor = Cursors.Hand;
            t.MouseLeftButtonUp += handler;
            interactive.Add(t);
            return t;
        }

        Grid BuildExpanded()
        {
            Grid root = new Grid();
            root.Margin = new Thickness(0);
            root.RowDefinitions.Add(new RowDefinition { Height = new GridLength(34) });
            root.RowDefinitions.Add(new RowDefinition { Height = new GridLength(1, GridUnitType.Star) });
            root.RowDefinitions.Add(new RowDefinition { Height = new GridLength(46) });

            // brand row + fold / close
            Grid top = new Grid();
            top.Margin = new Thickness(16, 12, 12, 0);
            top.ColumnDefinitions.Add(new ColumnDefinition { Width = new GridLength(1, GridUnitType.Star) });
            top.ColumnDefinitions.Add(new ColumnDefinition { Width = GridLength.Auto });
            StackPanel brand = new StackPanel();
            brand.Orientation = Orientation.Horizontal;
            brand.VerticalAlignment = VerticalAlignment.Center;
            brand.Children.Add(BrandWordmark());
            top.Children.Add(brand);

            StackPanel tools = new StackPanel();
            tools.Orientation = Orientation.Horizontal;
            tools.VerticalAlignment = VerticalAlignment.Center;
            TextBlock fold = Text("折叠", 10.5, "#77808D", false);
            fold.Margin = new Thickness(0, 0, 8, 0);
            fold.Cursor = Cursors.Hand;
            fold.MouseLeftButtonUp += OnCollapseClicked;
            interactive.Add(fold);
            TextBlock close = Text("×", 19, "#77808D", false);
            close.Margin = new Thickness(0, -2, 0, 0);
            close.Cursor = Cursors.Hand;
            close.MouseLeftButtonUp += OnCloseClicked;
            interactive.Add(close);
            tools.Children.Add(fold);
            tools.Children.Add(close);
            Grid.SetColumn(tools, 1);
            top.Children.Add(tools);
            Grid.SetRow(top, 0);
            root.Children.Add(top);

            if (Spec.Type == "confirm")
            {
                Border stripe = new Border();
                stripe.Height = 3;
                stripe.VerticalAlignment = VerticalAlignment.Top;
                stripe.Background = B("#F59E0B");
                stripe.Margin = new Thickness(0, -34, 0, 0);
                // sits above the brand row in a thin overlay
                stripe.IsHitTestVisible = false;
                Grid.SetRowSpan(stripe, 3);
                root.Children.Add(stripe);
            }
            else if (Spec.Type == "error")
            {
                Border bar = new Border();
                bar.Width = 4;
                bar.Background = B("#DC2626");
                bar.HorizontalAlignment = HorizontalAlignment.Left;
                bar.IsHitTestVisible = false;
                Grid.SetRowSpan(bar, 3);
                root.Children.Add(bar);
            }

            // main content
            Grid main = new Grid();
            main.Margin = new Thickness(14, 2, 14, 0);
            main.ColumnDefinitions.Add(new ColumnDefinition { Width = new GridLength(48) });
            main.ColumnDefinitions.Add(new ColumnDefinition { Width = new GridLength(1, GridUnitType.Star) });
            FrameworkElement badge = BadgeVisual();
            badge.VerticalAlignment = VerticalAlignment.Top;
            badge.Margin = new Thickness(0, 4, 0, 0);
            main.Children.Add(badge);
            StackPanel copy = new StackPanel();
            copy.Margin = new Thickness(4, 0, 0, 0);
            Border pill = new Border();
            pill.CornerRadius = new CornerRadius(9);
            pill.Padding = new Thickness(7, 2, 8, 2);
            pill.HorizontalAlignment = HorizontalAlignment.Left;
            string pillBg = Spec.Type == "done" ? "#D8F5EA" : Spec.Type == "confirm" ? "#FFE6AE" : "#FFE0E0";
            string pillFg = Spec.Type == "done" ? "#087A5B" : Spec.Type == "confirm" ? "#A15C00" : "#C02626";
            pill.Background = B(pillBg);
            pill.Child = Text("●  " + Spec.Eyebrow, 10.5, pillFg, true);
            copy.Children.Add(pill);
            TextBlock heading = Text(Spec.Heading, 15.5, "#1B2028", true);
            heading.Margin = new Thickness(0, 5, 0, 0);
            copy.Children.Add(heading);
            TextBlock detail = Text(Spec.Detail, 12, "#4B5563", false);
            detail.TextWrapping = TextWrapping.Wrap;
            detail.MaxHeight = 34;
            detail.Margin = new Thickness(0, 2, 0, 0);
            copy.Children.Add(detail);
            TextBlock session = Text(Spec.Title, 11, "#6B7280", false);
            session.Margin = new Thickness(0, 3, 0, 0);
            copy.Children.Add(session);
            Grid.SetColumn(copy, 1);
            main.Children.Add(copy);
            Grid.SetRow(main, 1);
            root.Children.Add(main);

            // footer
            Grid foot = new Grid();
            foot.Margin = new Thickness(14, 0, 14, 10);
            foot.ColumnDefinitions.Add(new ColumnDefinition { Width = new GridLength(1, GridUnitType.Star) });
            foot.ColumnDefinitions.Add(new ColumnDefinition { Width = GridLength.Auto });
            Border action = ActionButton(Spec.ActionLabel, false);
            Grid.SetColumn(action, 1);
            foot.Children.Add(action);
            Grid.SetRow(foot, 2);
            root.Children.Add(foot);
            return root;
        }

        Grid BuildCollapsed()
        {
            Grid bar = new Grid();
            bar.Margin = new Thickness(12, 0, 8, 0);
            bar.ColumnDefinitions.Add(new ColumnDefinition { Width = GridLength.Auto });
            bar.ColumnDefinitions.Add(new ColumnDefinition { Width = GridLength.Auto });
            bar.ColumnDefinitions.Add(new ColumnDefinition { Width = GridLength.Auto });
            bar.ColumnDefinitions.Add(new ColumnDefinition { Width = new GridLength(1, GridUnitType.Star) });
            bar.ColumnDefinitions.Add(new ColumnDefinition { Width = GridLength.Auto });
            bar.ColumnDefinitions.Add(new ColumnDefinition { Width = GridLength.Auto });
            bar.ColumnDefinitions.Add(new ColumnDefinition { Width = GridLength.Auto });

            FrameworkElement whale = Whale(18, 14);
            whale.VerticalAlignment = VerticalAlignment.Center;
            whale.Margin = new Thickness(0, 0, 6, 0);
            bar.Children.Add(whale);

            FrameworkElement miniBadge = BuildMiniBadge();
            miniBadge.Margin = new Thickness(0, 0, 6, 0);
            miniBadge.VerticalAlignment = VerticalAlignment.Center;
            Grid.SetColumn(miniBadge, 1);
            bar.Children.Add(miniBadge);

            string word = Spec.Type == "done" ? "运行结束" : Spec.Type == "confirm" ? "需要确认" : "运行异常";
            string wordColor = Spec.Type == "done" ? "#059669" : Spec.Type == "confirm" ? "#B45309" : "#DC2626";
            TextBlock w = Text(word, 11.5, wordColor, true);
            w.Margin = new Thickness(0, 0, 8, 0);
            w.VerticalAlignment = VerticalAlignment.Center;
            Grid.SetColumn(w, 2);
            bar.Children.Add(w);

            TextBlock title = Text(Spec.Title, 11.5, "#374151", false);
            title.Margin = new Thickness(0, 0, 6, 0);
            title.VerticalAlignment = VerticalAlignment.Center;
            Grid.SetColumn(title, 3);
            bar.Children.Add(title);

            Border action = ActionButton(Spec.ActionLabel, true);
            action.Margin = new Thickness(0, 0, 4, 0);
            Grid.SetColumn(action, 4);
            bar.Children.Add(action);

            FrameworkElement expand = MiniLink("展开", OnExpandClicked);
            expand.VerticalAlignment = VerticalAlignment.Center;
            Grid.SetColumn(expand, 5);
            bar.Children.Add(expand);

            FrameworkElement close = MiniLink("×", OnCloseClicked);
            close.VerticalAlignment = VerticalAlignment.Center;
            Grid.SetColumn(close, 6);
            bar.Children.Add(close);
            return bar;
        }

        FrameworkElement BuildMiniBadge()
        {
            Grid g = new Grid();
            g.Width = 22; g.Height = 22;
            if (Spec.Type == "done")
            {
                Ellipse e = new Ellipse();
                e.Width = 20; e.Height = 20;
                e.Fill = G("#34D399", 0.0, "#059669", 1.0);
                g.Children.Add(e);
                Path check = new Path();
                check.Data = Geometry.Parse("M 0,0 L 4,4 L 11,-4");
                check.Stroke = Brushes.White;
                check.StrokeThickness = 2.2;
                check.StrokeStartLineCap = PenLineCap.Round;
                check.StrokeEndLineCap = PenLineCap.Round;
                check.StrokeLineJoin = PenLineJoin.Round;
                check.HorizontalAlignment = HorizontalAlignment.Center;
                check.VerticalAlignment = VerticalAlignment.Center;
                g.Children.Add(check);
            }
            else if (Spec.Type == "confirm")
            {
                Border b = new Border();
                b.Width = 20; b.Height = 20;
                b.CornerRadius = new CornerRadius(6);
                b.Background = G("#FDE68A", 0.0, "#F59E0B", 1.0);
                TextBlock q = Text("?", 12, "#3B2400", true);
                q.HorizontalAlignment = HorizontalAlignment.Center;
                q.TextAlignment = TextAlignment.Center;
                b.Child = q;
                g.Children.Add(b);
            }
            else
            {
                Border b = new Border();
                b.Width = 20; b.Height = 20;
                b.CornerRadius = new CornerRadius(5);
                b.Background = B("#FEE2E2");
                TextBlock ex = Text("!", 13, "#DC2626", true);
                ex.HorizontalAlignment = HorizontalAlignment.Center;
                ex.TextAlignment = TextAlignment.Center;
                b.Child = ex;
                g.Children.Add(b);
            }
            return g;
        }

        void StartShake()
        {
            TranslateTransform tt = new TranslateTransform();
            card.RenderTransform = tt;
            DoubleAnimationUsingKeyFrames anim = new DoubleAnimationUsingKeyFrames();
            anim.Duration = new Duration(TimeSpan.FromMilliseconds(440));
            double[] ks = new double[] { 0, -6, 6, -4, 4, -2, 0 };
            for (int i = 0; i < ks.Length; i++)
                anim.KeyFrames.Add(new LinearDoubleKeyFrame(ks[i], KeyTime.FromTimeSpan(TimeSpan.FromMilliseconds(i * 60))));
            tt.BeginAnimation(TranslateTransform.XProperty, anim);
        }

        void StartPulse()
        {
            // Pulse ring is animated directly in BadgeVisual; kept as a hook for
            // custom card types that may want a different entrance effect.
            pendingPulse = true;
        }
    }

    sealed class Controller
    {
        public static Controller Instance;
        public static string AssetPath = "";
        public bool AutoCollapse = true;
        readonly Dictionary<string, CardWindow> cards = new Dictionary<string, CardWindow>();
        readonly List<string> order = new List<string>();
        readonly object outputLock = new object();

        public void HandleLine(string line)
        {
            if (string.IsNullOrWhiteSpace(line)) return;
            Dictionary<string, object> msg = null;
            try
            {
                JavaScriptSerializer js = new JavaScriptSerializer();
                js.MaxJsonLength = 1024 * 1024;
                msg = js.DeserializeObject(line) as Dictionary<string, object>;
            }
            catch (Exception ex) { Log("invalid command: " + ex.Message); return; }
            if (msg == null) return;
            string cmd = Convert.ToString(msg.ContainsKey("cmd") ? msg["cmd"] : "");
            Application.Current.Dispatcher.BeginInvoke(new Action(delegate { Dispatch(cmd, msg); }));
        }

        void Dispatch(string cmd, Dictionary<string, object> msg)
        {
            try
            {
                if (cmd == "show")
                {
                    Dictionary<string, object> raw = msg.ContainsKey("card") ? msg["card"] as Dictionary<string, object> : null;
                    if (raw == null) return;
                    CardSpec spec = new CardSpec();
                    spec.Id = Str(raw, "id");
                    spec.Owner = Str(msg, "owner");
                    spec.Type = Str(raw, "type");
                    spec.SessionId = Str(raw, "sessionId");
                    spec.Title = Str(raw, "title");
                    spec.Eyebrow = Str(raw, "eyebrow");
                    spec.Heading = Str(raw, "heading");
                    spec.Detail = Str(raw, "detail");
                    spec.ActionLabel = Str(raw, "actionLabel");
                    try { spec.Demo = Convert.ToBoolean(raw.ContainsKey("demo") ? raw["demo"] : false); } catch { }
                    if (string.IsNullOrEmpty(spec.Id) || string.IsNullOrEmpty(spec.Type)) return;
                    // HTTP retry/replay can repeat the same logical show. The
                    // existing native window is that card already: keep its
                    // animation, timer and z-order instead of recreating it.
                    if (cards.ContainsKey(spec.Id)) return;
                    bool startCollapsed = false;
                    try { startCollapsed = msg.ContainsKey("collapsed") && Convert.ToBoolean(msg["collapsed"]); } catch { }
                    CardWindow cw = new CardWindow(spec, AutoCollapse);
                    cards[spec.Id] = cw;
                    order.Add(spec.Id);
                    if (startCollapsed) cw.SetCollapsed(true, false);
                    cw.Window.Show();
                    Reflow();
                }
                else if (cmd == "remove")
                {
                    RemoveInternal(Str(msg, "id"), false, null, Str(msg, "owner"));
                }
                else if (cmd == "reset")
                {
                    string owner = Str(msg, "owner");
                    foreach (string id in new List<string>(order)) RemoveInternal(id, false, null, owner);
                }
                else if (cmd == "prefs")
                {
                    object ac;
                    if (msg.TryGetValue("autoCollapse", out ac)) AutoCollapse = Convert.ToBoolean(ac);
                    foreach (CardWindow cw in cards.Values) cw.ApplyPrefs(AutoCollapse);
                }
                else if (cmd == "collapseAll")
                {
                    string owner = Str(msg, "owner");
                    foreach (CardWindow cw in cards.Values)
                    {
                        // Folding is scoped to the requesting DSH window too;
                        // another window's reminders keep their state.
                        if (!string.Equals(cw.Spec.Owner ?? "", owner, StringComparison.Ordinal)) continue;
                        if (!cw.Collapsed && !cw.Leaving) cw.SetCollapsed(true, false);
                    }
                }
                else if (cmd == "quit")
                {
                    List<CardWindow> closing = new List<CardWindow>(cards.Values);
                    cards.Clear();
                    order.Clear();
                    foreach (CardWindow cw in closing) CloseWindow(cw);
                    Application.Current.Shutdown(0);
                }
            }
            catch (Exception ex) { Log("dispatch failed: " + ex.Message); }
        }

        static string Str(Dictionary<string, object> d, string key)
        {
            object v;
            if (d != null && d.TryGetValue(key, out v) && v != null) return Convert.ToString(v);
            return "";
        }

        public void Primary(CardWindow cw)
        {
            string id = cw.Spec.Id;
            Emit("primary", id, cw.Spec);
            // Demo previews are renderer-only UI samples; they must never wake
            // or focus DSH. Real reminders keep the single-owner fallback.
            // Ask for DSH's foreground while this clicked card (and therefore
            // its input-active helper window) is still registered and alive.
            if (!cw.Spec.Demo)
            {
                HashSet<string> owners = new HashSet<string>();
                string owner = cw.Spec.Owner ?? "";
                owners.Add(owner);
                foreach (CardWindow other in cards.Values)
                {
                    if (object.ReferenceEquals(other, cw)) continue;
                    string otherOwner = other.Spec.Owner ?? "";
                    if (!string.Equals(otherOwner, owner, StringComparison.Ordinal)) owners.Add(otherOwner);
                }
                Native.FocusDsh(owners.Count);
            }
            RemoveInternal(id, false, null);
        }

        public void RemoveFromUser(CardWindow cw)
        {
            string id = cw.Spec.Id;
            Emit("close", id, cw.Spec);
            RemoveInternal(id, false, null);
        }

        void RemoveInternal(string id, bool emit, string evt, string owner = null)
        {
            CardWindow cw;
            if (string.IsNullOrEmpty(id) || !cards.TryGetValue(id, out cw)) return;
            if (owner != null && !string.Equals(cw.Spec.Owner ?? "", owner, StringComparison.Ordinal)) return;
            cards.Remove(id);
            order.Remove(id);
            CloseWindow(cw);
            if (emit && evt != null) Emit(evt, id, cw.Spec);
            Reflow();
        }

        void CloseWindow(CardWindow cw)
        {
            if (cw == null) return;
            cw.Cleanup();
            try { cw.Window.Close(); } catch { }
        }

        public void OnWindowClosed(CardWindow cw)
        {
            if (cw == null) return;
            string id = cw.Spec.Id;
            CardWindow current;
            if (!string.IsNullOrEmpty(id) && cards.TryGetValue(id, out current) && object.ReferenceEquals(current, cw))
            {
                cards.Remove(id);
                order.Remove(id);
            }
            cw.Cleanup();
            Reflow();
        }

        void Emit(string evt, string id, CardSpec spec)
        {
            try
            {
                Dictionary<string, object> d = new Dictionary<string, object>();
                d["event"] = evt;
                d["id"] = id;
                d["owner"] = spec != null ? spec.Owner : "";
                d["sessionId"] = spec != null ? spec.SessionId : "";
                d["demo"] = spec != null && spec.Demo;
                string line = new JavaScriptSerializer().Serialize(d);
                lock (outputLock)
                {
                    StreamWriter o = new StreamWriter(Console.OpenStandardOutput(), new UTF8Encoding(false));
                    o.AutoFlush = true;
                    o.WriteLine(line);
                }
            }
            catch { }
        }

        public void Reflow()
        {
            Rect wa = SystemParameters.WorkArea;
            List<CardWindow> stack = new List<CardWindow>();
            for (int i = 0; i < order.Count; i++)
            {
                CardWindow cw;
                if (!cards.TryGetValue(order[i], out cw)) continue;
                stack.Add(cw);
            }
            int n = stack.Count;
            if (n == 0) return;
            double[] tops = ComputeLayout(wa, stack);
            for (int i = 0; i < n; i++)
            {
                stack[i].Window.Left = wa.Right - 16 - CardWindow.CardWidth - CardWindow.Pad;
                stack[i].Window.Top = tops[i];
            }
        }

        // Pure geometry for the native stack. Kept separate from the live
        // windows so the same calculation can be exercised at several work
        // area sizes by the isolated native regression probe.
        internal double[] ComputeLayout(Rect wa, IList<CardWindow> stack)
        {
            int n = stack.Count;
            if (n == 0) return new double[0];
            double x = wa.Right - 16 - CardWindow.CardWidth - CardWindow.Pad;
            double minTop = wa.Top + 8;
            double bottom = wa.Bottom - 16;
            double[] tops = new double[n];
            double y = bottom;
            for (int i = n - 1; i >= 0; i--)
            {
                double h = stack[i].Collapsed ? CardWindow.BarHeight : CardWindow.CardHeight;
                y -= h + CardWindow.Pad;
                tops[i] = y;
                y -= CardWindow.Pad;
            }
            // The normal stack grows upward from the bottom-right corner and
            // is left byte-for-byte unchanged while it fits. When it does not,
            // pin the newest card at its normal fully-visible bottom position
            // and compress only the spacing above it so every card stays in
            // the work area. No card is folded, removed or resized here.
            if (tops[0] < minTop)
            {
                double newestTop = Math.Max(tops[n - 1], minTop);
                double span = tops[n - 1] - tops[0];
                double room = newestTop - minTop;
                if (n > 1 && span > 0 && room < span)
                {
                    double factor = Math.Max(0, room) / span;
                    for (int i = 0; i < n - 1; i++)
                        tops[i] = newestTop - (tops[n - 1] - tops[i]) * factor;
                }
                else
                {
                    for (int i = 0; i < n - 1; i++) tops[i] = newestTop;
                }
                tops[n - 1] = newestTop;
            }
            return tops;
        }

        public void Log(string msg)
        {
            try { Console.Error.WriteLine(msg); } catch { }
        }
    }

    static class Program
    {
        [STAThread]
        static void Main(string[] args)
        {
            for (int i = 0; i < args.Length; i++)
                if (args[i] == "--asset" && i + 1 < args.Length) Controller.AssetPath = args[i + 1];
            Application app = new Application();
            app.ShutdownMode = ShutdownMode.OnExplicitShutdown;
            Controller c = new Controller();
            Controller.Instance = c;
            Thread reader = new Thread(delegate()
            {
                try
                {
                    using (StreamReader input = new StreamReader(Console.OpenStandardInput(), new UTF8Encoding(false)))
                    {
                        string line;
                        while ((line = input.ReadLine()) != null) c.HandleLine(line);
                    }
                }
                catch (Exception ex) { c.Log("stdin closed: " + ex.Message); }
                try { app.Dispatcher.BeginInvoke(new Action(delegate { app.Shutdown(0); })); } catch { }
            });
            reader.IsBackground = true;
            reader.Start();
            app.Run();
        }
    }
}
