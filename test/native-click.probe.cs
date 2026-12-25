// Isolated native-card input probe. It uses the real compiled helper and real
// OS mouse input (cursor restored in finally). The probe window is an
// independent, 1%-opacity test card, never a DSH reminder or its host, and is
// destroyed after each assertion.
using System;
using System.Collections;
using System.Collections.Generic;
using System.Reflection;
using System.Runtime.InteropServices;
using System.Windows;
using System.Windows.Controls;
using System.Windows.Input;
using System.Windows.Interop;
using System.Windows.Media;
using System.Windows.Threading;

public static class NativeClickProbe
{
    [StructLayout(LayoutKind.Sequential)] struct POINT { public int X; public int Y; }
    [DllImport("user32.dll")] static extern bool GetCursorPos(out POINT p);
    [DllImport("user32.dll")] static extern bool SetCursorPos(int x, int y);
    [DllImport("user32.dll")] static extern IntPtr WindowFromPoint(POINT p);
    [DllImport("user32.dll")] static extern void mouse_event(uint flags, uint dx, uint dy, uint data, UIntPtr extra);
    [DllImport("user32.dll")] static extern bool SetForegroundWindow(IntPtr hWnd);
    [DllImport("user32.dll")] static extern bool BringWindowToTop(IntPtr hWnd);
    [DllImport("user32.dll")] static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);
    [DllImport("user32.dll")] static extern IntPtr GetForegroundWindow();
    [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint pid);
    [DllImport("kernel32.dll")] static extern uint GetCurrentThreadId();
    [DllImport("user32.dll")] static extern bool AttachThreadInput(uint attach, uint attachTo, bool link);
    [DllImport("user32.dll")] static extern IntPtr SetFocus(IntPtr hWnd);
    [DllImport("user32.dll")] static extern void keybd_event(byte vk, byte scan, uint flags, UIntPtr extra);

    const BindingFlags AnyInstance = BindingFlags.Instance | BindingFlags.Public | BindingFlags.NonPublic;
    static Assembly helper;
    static Type controllerType, cardType, specType;
    static object controller;
    static IDictionary cards;
    static IList order;
    static FieldInfo windowField;
    static int failures;

    [STAThread]
    public static int Main(string[] args)
    {
        string helperPath = args[0];
        helper = Assembly.LoadFrom(helperPath);
        controllerType = helper.GetType("DshNotifyCards.Controller", true);
        cardType = helper.GetType("DshNotifyCards.CardWindow", true);
        specType = helper.GetType("DshNotifyCards.CardSpec", true);
        windowField = cardType.GetField("Window", AnyInstance);
        controller = Activator.CreateInstance(controllerType, true);
        controllerType.GetField("Instance", BindingFlags.Static | BindingFlags.Public).SetValue(null, controller);
        controllerType.GetField("AutoCollapse", AnyInstance).SetValue(controller, false);
        cards = (IDictionary)controllerType.GetField("cards", AnyInstance).GetValue(controller);
        order = (IList)controllerType.GetField("order", AnyInstance).GetValue(controller);

        Application app = new Application();
        app.ShutdownMode = ShutdownMode.OnExplicitShutdown;

        // Keep a second owner in the controller so Primary's native focus
        // fallback is intentionally disabled during the probe.
        object dummy = NewCard("probe-dummy", "done", "probe-other-owner", "隔离探针占位", "占位");
        cards.Add("probe-dummy", dummy);
        try
        {
            ExpandedBodyText();
            ExpandedBlankSpace();
            PrimaryButton();
            FoldButton();
            ExpandedCloseButton();
            CollapsedBodyText();
            ExpandButton();
            CollapsedCloseButton();
        }
        finally
        {
            Cleanup(dummy);
        }
        Console.Error.WriteLine("NATIVE_CLICK_PROBE failures=" + failures);
        app.Shutdown();
        return failures == 0 ? 0 : 1;
    }

    static object NewCard(string id, string type, string owner, string title, string heading)
    {
        object spec = Activator.CreateInstance(specType, true);
        Set(spec, "Id", id); Set(spec, "Owner", owner); Set(spec, "Type", type);
        Set(spec, "SessionId", "probe-session"); Set(spec, "Title", title);
        Set(spec, "Eyebrow", "运行结束"); Set(spec, "Heading", heading);
        Set(spec, "Detail", "卡片主体、空白处与折叠条均应由真实鼠标消息打开会话");
        Set(spec, "ActionLabel", "查看会话"); Set(spec, "Demo", false);
        return Activator.CreateInstance(cardType, AnyInstance, null, new object[] { spec, false }, null);
    }

    static void Set(object target, string field, object value)
    {
        target.GetType().GetField(field, AnyInstance).SetValue(target, value);
    }
    static object Get(object target, string field)
    {
        return target.GetType().GetField(field, AnyInstance).GetValue(target);
    }
    static string Id(object card) { return (string)Get(Get(card, "Spec"), "Id"); }

    static Window OnDesktop(object card)
    {
        Window w = (Window)windowField.GetValue(card);
        w.Topmost = false;
        w.ShowActivated = true;
        w.ShowInTaskbar = false;
        Rect wa = SystemParameters.WorkArea;
        w.Left = wa.Right - 500;
        w.Top = wa.Top + 100;
        cards[Id(card)] = card;
        order.Add(Id(card));
        w.Loaded += delegate
        {
            w.BeginAnimation(UIElement.OpacityProperty, null);
            w.Opacity = 0.01;
        };
        w.Show();
        Pump(380);
        w.BeginAnimation(UIElement.OpacityProperty, null);
        w.Opacity = 0.01;
        EnsureForeground(w);
        return w;
    }

    // A foreground-lock race can make an Activate call a no-op; wait for the
    // isolated probe window to own the foreground again after live changes
    // such as collapsing/expanding a transparent probe window.
    static void EnsureForeground(Window w)
    {
        // The probe owns a topmost scratch window. Assert that before asking
        // the shell for foreground so a previous scratch window closing cannot
        // leave us behind the foreground lock.
        w.Topmost = false;
        w.Topmost = true;
        w.UpdateLayout();
        IntPtr hwnd = new System.Windows.Interop.WindowInteropHelper(w).Handle;
        uint foregroundPid;
        uint probeThread = GetCurrentThreadId();
        // WPF's IsActive can remain true after another window has taken the
        // real foreground. Require both states and reattach to whichever
        // thread currently owns the foreground on every recovery attempt.
        for (int attempt = 0; attempt < 40; attempt++)
        {
            bool ownsForeground = hwnd != IntPtr.Zero && GetForegroundWindow() == hwnd;
            if (w.IsActive && ownsForeground) break;
            uint foregroundThread = GetWindowThreadProcessId(GetForegroundWindow(), out foregroundPid);
            bool attached = foregroundThread != 0 && foregroundThread != probeThread && AttachThreadInput(probeThread, foregroundThread, true);
            try
            {
                if (hwnd != IntPtr.Zero)
                {
                    ShowWindow(hwnd, 5);
                    BringWindowToTop(hwnd);
                    SetForegroundWindow(hwnd);
                    SetFocus(hwnd);
                }
                w.Activate();
                if (!w.IsActive || hwnd == IntPtr.Zero || GetForegroundWindow() != hwnd)
                {
                    // Synthetic Alt breaks the shell's foreground-lock heuristic
                    // without sending any input to another application.
                    keybd_event(0x12, 0, 0, UIntPtr.Zero);
                    if (hwnd != IntPtr.Zero) SetForegroundWindow(hwnd);
                    keybd_event(0x12, 0, 2, UIntPtr.Zero);
                    w.Activate();
                }
                Pump(100);
            }
            finally
            {
                if (attached) AttachThreadInput(probeThread, foregroundThread, false);
            }
        }
        w.UpdateLayout();
        Pump(100);
        if (!w.IsActive) throw new InvalidOperationException("isolated probe window did not become active");
        if (hwnd == IntPtr.Zero || GetForegroundWindow() != hwnd) throw new InvalidOperationException("isolated probe window did not own the real foreground");
    }

    static void Pump(int ms)
    {
        DispatcherFrame frame = new DispatcherFrame();
        DispatcherTimer timer = new DispatcherTimer(DispatcherPriority.Background, Dispatcher.CurrentDispatcher);
        timer.Interval = TimeSpan.FromMilliseconds(ms);
        timer.Tick += delegate { timer.Stop(); frame.Continue = false; };
        timer.Start();
        Dispatcher.PushFrame(frame);
    }

    static IEnumerable<FrameworkElement> Descendants(DependencyObject root)
    {
        int n = VisualTreeHelper.GetChildrenCount(root);
        for (int i = 0; i < n; i++)
        {
            DependencyObject child = VisualTreeHelper.GetChild(root, i);
            FrameworkElement fe = child as FrameworkElement;
            if (fe != null) yield return fe;
            foreach (FrameworkElement nested in Descendants(child)) yield return nested;
        }
    }

    static FrameworkElement VisibleText(object card, string text)
    {
        foreach (FrameworkElement fe in Descendants((Window)windowField.GetValue(card)))
        {
            TextBlock tb = fe as TextBlock;
            if (tb != null && tb.Text == text && tb.IsVisible && tb.ActualWidth > 0 && tb.ActualHeight > 0) return tb;
        }
        throw new InvalidOperationException("visible text not found: " + text);
    }

    static void Click(Window w, FrameworkElement target, string label)
    {
        Point p = target.TranslatePoint(new Point(target.ActualWidth / 2, target.ActualHeight / 2), w);
        ClickAt(w, p, label);
    }

    static void ClickAt(Window w, Point p, string label)
    {
        POINT previous;
        GetCursorPos(out previous);
        try
        {
            // Collapse/expand resizes and repositions this topmost test window;
            // reassert foreground before every hardware-level click so another
            // concurrently opened native window cannot absorb the input.
            EnsureForeground(w);
            Point screen = w.PointToScreen(p);
            int x = (int)Math.Round(screen.X);
            int y = (int)Math.Round(screen.Y);
            EnsurePointerTarget(w, x, y);
            // Do not inject a relative mouse move here. The old dx=1 probe
            // nudged the pointer off tiny controls such as the collapsed "×"
            // after measuring their center; SetCursorPos already positions
            // the real hardware pointer for the OS button down/up below.
            // Pin once more immediately before the button sequence so an
            // unrelated physical mouse movement during the hover settle window
            // is rejected before any injected input can reach the card.
            if (!SetCursorPos(x, y)) throw new InvalidOperationException("SetCursorPos failed immediately before click");
            POINT actual;
            GetCursorPos(out actual);
            POINT point;
            point.X = x;
            point.Y = y;
            if (actual.X != x || actual.Y != y || !w.IsActive || WindowFromPoint(point) != new System.Windows.Interop.WindowInteropHelper(w).Handle)
                throw new InvalidOperationException("probe pointer/foreground lost before click: " + label + " at " + x + "," + y);
            // A real OS mouse button sequence at the current hardware cursor
            // location; WPF performs its own visual-tree hit test.
            mouse_event(0x0002, 0, 0, 0, UIntPtr.Zero);
            Pump(35);
            mouse_event(0x0004, 0, 0, 0, UIntPtr.Zero);
            Pump(240);
            POINT after;
            GetCursorPos(out after);
            IntPtr targetHwnd = new System.Windows.Interop.WindowInteropHelper(w).Handle;
            Console.Error.WriteLine("PROBE os-click " + label + " at " + x + "," + y + " cursorBefore=" + actual.X + "," + actual.Y + " actual=" + after.X + "," + after.Y + " opacity=" + w.Opacity + " active=" + w.IsActive + " fgMatches=" + (GetForegroundWindow() == targetHwnd) + " hwnd=" + targetHwnd + " window=" + w.Left + "," + w.Top + "," + w.ActualWidth + "x" + w.ActualHeight + " utc=" + DateTime.UtcNow.ToString("HH:mm:ss.fff"));
            // A physical pointer movement during the press/release cannot be
            // treated as a passing click even if the oracle happens to agree.
            if (after.X != x || after.Y != y)
                throw new InvalidOperationException("hardware pointer moved during click " + label + " from " + x + "," + y + " to " + after.X + "," + after.Y);
        }
        finally
        {
            SetCursorPos(previous.X, previous.Y);
            Pump(80);
        }
    }

    static void EnsurePointerTarget(Window w, int x, int y)
    {
        IntPtr hwnd = new IntPtr(0);
        for (int attempt = 0; attempt < 12; attempt++)
        {
            EnsureForeground(w);
            hwnd = new System.Windows.Interop.WindowInteropHelper(w).Handle;
            if (!SetCursorPos(x, y)) throw new InvalidOperationException("SetCursorPos failed at " + x + "," + y);
            Pump(100);
            POINT actual;
            GetCursorPos(out actual);
            POINT point;
            point.X = x;
            point.Y = y;
            IntPtr hit = WindowFromPoint(point);
            bool foreground = GetForegroundWindow() == hwnd;
            if (w.IsActive && foreground && hit == hwnd && actual.X == x && actual.Y == y) return;
            Console.Error.WriteLine("PROBE retry-target " + attempt + " active=" + w.IsActive + " foreground=" + foreground + " hit=" + (hit == hwnd) + " actual=" + actual.X + "," + actual.Y);
        }
        throw new InvalidOperationException("isolated probe window is not the active foreground hit target at " + x + "," + y);
    }

    static void Check(string name, bool ok)
    {
        if (!ok) failures++;
        Console.Error.WriteLine("NATIVE_CLICK " + (ok ? "PASS " : "FAIL ") + name);
    }

    // The parent owns the strict per-click event oracle. Stop the dispatcher
    // after each OS click until the parent has checked the exact stdout event
    // (type/id/owner/session/demo/count) for that click.
    static void EndCase(string label)
    {
        Console.Error.WriteLine("PROBE case-end " + label);
        Console.Error.Flush();
        string ack = Console.In.ReadLine();
        if (ack != "NEXT") throw new InvalidOperationException("event oracle rejected or did not acknowledge " + label);
    }

    static bool Contains(object card)
    {
        string id = Id(card);
        return cards.Contains(id) && object.ReferenceEquals(cards[id], card);
    }

    static void Cleanup(object card)
    {
        string id = Id(card);
        if (cards.Contains(id) && object.ReferenceEquals(cards[id], card)) { cards.Remove(id); order.Remove(id); }
        cardType.GetMethod("Cleanup", AnyInstance).Invoke(card, null);
        Window w = (Window)windowField.GetValue(card);
        try { w.Close(); } catch { }
    }

    static void ExpandedBodyText()
    {
        object c = NewCard("probe-body-text", "done", "probe-owner", "回归探针会话", "主体文字点击验证");
        Window w = OnDesktop(c);
        Click(w, VisibleText(c, "主体文字点击验证"), "expanded-body-text");
        Check("expanded plain text triggers primary", !Contains(c));
        EndCase("expanded-body-text");
        Cleanup(c);
    }

    static void ExpandedBlankSpace()
    {
        object c = NewCard("probe-body-blank", "done", "probe-owner", "回归探针会话", "空白区域点击验证");
        Window w = OnDesktop(c);
        Border card = (Border)Get(c, "card");
        Point p = card.TranslatePoint(new Point(24, 180), w);
        ClickAt(w, p, "expanded-blank-space");
        Check("expanded unpainted layout space triggers primary", !Contains(c));
        EndCase("expanded-blank-space");
        Cleanup(c);
    }

    static void PrimaryButton()
    {
        object c = NewCard("probe-primary", "done", "probe-owner", "回归探针会话", "主按钮点击验证");
        WinOnDesktop(c);
        Click(Window(c), VisibleText(c, "查看会话"), "primary-button-text");
        Check("primary button still triggers primary exactly once", !Contains(c));
        EndCase("primary-button-text");
        Cleanup(c);
    }

    static void FoldButton()
    {
        object c = NewCard("probe-fold", "done", "probe-owner", "回归探针会话", "折叠按钮点击验证");
        WinOnDesktop(c);
        Click(Window(c), VisibleText(c, "折叠"), "fold-button");
        Window w = Window(c);
        bool collapsed = (bool)Get(c, "Collapsed") && (bool)Get(c, "FoldManual") && Contains(c) &&
            ((Grid)Get(c, "collapsed")).Visibility == Visibility.Visible &&
            ((Grid)Get(c, "expanded")).Visibility == Visibility.Collapsed &&
            Math.Abs(w.Height - 62) < 0.01 && Math.Abs(w.ActualHeight - 62) < 0.5;
        Check("fold button collapses without primary", collapsed);
        EndCase("fold-button");
        Cleanup(c);
    }

    static void ExpandedCloseButton()
    {
        object c = NewCard("probe-close-expanded", "done", "probe-owner", "回归探针会话", "关闭按钮点击验证");
        WinOnDesktop(c);
        Click(Window(c), VisibleText(c, "×"), "expanded-close");
        Check("expanded close button closes without primary", !Contains(c));
        EndCase("expanded-close");
        Cleanup(c);
    }

    static void CollapsedBodyText()
    {
        object c = NewCard("probe-collapsed-body", "done", "probe-owner", "折叠条主体会话", "折叠条点击验证");
        Window w = WinOnDesktop(c);
        cardType.GetMethod("SetCollapsed", AnyInstance).Invoke(c, new object[] { true, false });
        Pump(100);
        Click(w, VisibleText(c, "折叠条主体会话"), "collapsed-bar-body-text");
        Check("collapsed bar body text triggers primary", !Contains(c));
        EndCase("collapsed-bar-body-text");
        Cleanup(c);
    }

    static void ExpandButton()
    {
        object c = NewCard("probe-expand", "done", "probe-owner", "折叠条主体会话", "展开按钮点击验证");
        Window w = WinOnDesktop(c);
        cardType.GetMethod("SetCollapsed", AnyInstance).Invoke(c, new object[] { true, false });
        Pump(100);
        Click(w, VisibleText(c, "展开"), "expand-button");
        bool expanded = !(bool)Get(c, "Collapsed") && !(bool)Get(c, "FoldManual") && Contains(c) &&
            ((Grid)Get(c, "expanded")).Visibility == Visibility.Visible &&
            ((Grid)Get(c, "collapsed")).Visibility == Visibility.Collapsed &&
            Math.Abs(w.Height - 224) < 0.01 && Math.Abs(w.ActualHeight - 224) < 0.5;
        Check("expand button expands without primary", expanded);
        EndCase("expand-button");
        Cleanup(c);
    }

    static void CollapsedCloseButton()
    {
        object c = NewCard("probe-close-collapsed", "done", "probe-owner", "折叠条主体会话", "折叠条关闭验证");
        Window w = WinOnDesktop(c);
        cardType.GetMethod("SetCollapsed", AnyInstance).Invoke(c, new object[] { true, false });
        Pump(100);
        Click(w, VisibleText(c, "×"), "collapsed-close");
        Check("collapsed close button closes without primary", !Contains(c));
        EndCase("collapsed-close");
        Cleanup(c);
    }

    static Window Window(object card) { return (Window)windowField.GetValue(card); }
    static Window WinOnDesktop(object card) { return Window(card).IsLoaded ? Window(card) : OnDesktop(card); }
}
