// Isolated native contract probe. It loads the freshly built helper EXE and
// checks the shared layout geometry plus lifecycle cleanup without showing any
// card window, starting DSH, emitting a real notification, clicking or typing.
// The R2 checks reflectively invoke Controller.Primary directly; they do not
// call CardWindow.OnCardClicked or exercise a real mouse click.
using System;
using System.Collections;
using System.Collections.Generic;
using System.Reflection;
using System.Windows;
using System.Windows.Controls;
using System.Windows.Threading;

public static class NativeContractProbe
{
    const BindingFlags AnyInstance = BindingFlags.Instance | BindingFlags.Public | BindingFlags.NonPublic;
    static Assembly helper;
    static Type controllerType, cardType, specType;
    static object controller;
    static IDictionary cards;
    static IList order;
    static int failures;
    static int focusCalls;
    static int lastFocusOwners = -1;
    static object focusTarget;
    // Observations captured synchronously inside the test-only FocusHook while
    // Controller.Primary is called directly by reflection. This path bypasses
    // CardWindow.OnCardClicked, so Leaving=false and an enabled timer here are
    // direct-call observations, not claims about a real mouse click.
    static bool directPrimaryTargetRegistered;
    static bool directPrimaryTargetOrdered;
    static bool directPrimaryTargetCleanedFalse;
    static bool directPrimaryTargetLeavingFalse;
    static bool directPrimaryTargetContentPresent;
    static bool directPrimaryTargetTimerEnabled;

    [STAThread]
    public static int Main(string[] args)
    {
        helper = Assembly.LoadFrom(args[0]);
        controllerType = helper.GetType("DshNotifyCards.Controller", true);
        cardType = helper.GetType("DshNotifyCards.CardWindow", true);
        specType = helper.GetType("DshNotifyCards.CardSpec", true);
        controller = Activator.CreateInstance(controllerType, true);
        controllerType.GetField("Instance", BindingFlags.Static | BindingFlags.Public).SetValue(null, controller);
        cards = (IDictionary)controllerType.GetField("cards", AnyInstance).GetValue(controller);
        order = (IList)controllerType.GetField("order", AnyInstance).GetValue(controller);
        // Observe the helper's native focus gate without touching any real DSH
        // window. The production hook stays null; this probe is its only setter.
        Type nativeType = helper.GetType("DshNotifyCards.Native", true);
        Type hookType = helper.GetType("DshNotifyCards.Native+FocusDshHandler", true);
        FieldInfo hookField = nativeType.GetField("FocusHook", BindingFlags.Static | BindingFlags.NonPublic | BindingFlags.Public);
        MethodInfo onFocus = typeof(NativeContractProbe).GetMethod("OnFocus", BindingFlags.Static | BindingFlags.NonPublic);
        hookField.SetValue(null, Delegate.CreateDelegate(hookType, onFocus));
        Application app = new Application();
        app.ShutdownMode = ShutdownMode.OnExplicitShutdown;

        FocusCandidates();
        Set(controller, "AutoCollapse", false);
        Geometry();
        Set(controller, "AutoCollapse", true);
        // These lifecycle checks invoke Controller.Primary directly by
        // reflection. They never invoke CardWindow.OnCardClicked, click a card,
        // show a window, or focus a real DSH window; FocusHook only records the
        // state seen at Primary's native focus gate.
        LifecyclePrimary();
        LifecycleFocusPolicy();
        LifecycleUserClose();
        LifecycleHostRemove();
        LifecycleReset();
        LifecycleOwnerIsolation();
        LifecycleWindowClosed();
        LifecycleQuit();
        Console.Error.WriteLine("NATIVE_CONTRACT failures=" + failures);
        return failures == 0 ? 0 : 1;
    }

    static object NewCard(string id, string type, string owner, string heading, bool demo = false)
    {
        object spec = Activator.CreateInstance(specType, true);
        Set(spec, "Id", id); Set(spec, "Owner", owner); Set(spec, "Type", type);
        Set(spec, "SessionId", "probe-session"); Set(spec, "Title", "隔离探针");
        Set(spec, "Eyebrow", "运行结束"); Set(spec, "Heading", heading);
        Set(spec, "Detail", "仅用于隔离的原生契约验证");
        Set(spec, "ActionLabel", "查看会话"); Set(spec, "Demo", demo);
        // false only affects the constructor's explicit false parameter; the
        // real timer gate also checks Controller.Instance.AutoCollapse.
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
    static string Id(object card)
    {
        return (string)Get(Get(card, "Spec"), "Id");
    }
    static void Check(string name, bool ok)
    {
        if (!ok) { failures++; Console.Error.WriteLine("NATIVE_CONTRACT FAIL " + name); }
        else Console.Error.WriteLine("NATIVE_CONTRACT PASS " + name);
    }

    static void OnFocus(int knownOwners)
    {
        // Test-only FocusHook callback, reached synchronously from Primary's
        // Native.FocusDsh. It records observations for the direct Primary call
        // and never calls a Win32 enumeration or focus API.
        focusCalls++;
        lastFocusOwners = knownOwners;
        object cw = focusTarget;
        if (cw == null) return;
        string id = Id(cw);
        directPrimaryTargetRegistered = cards.Contains(id) && object.ReferenceEquals(cards[id], cw);
        bool ordered = false;
        foreach (object item in order)
            if (string.Equals(item as string, id, StringComparison.Ordinal)) ordered = true;
        directPrimaryTargetOrdered = ordered;
        directPrimaryTargetCleanedFalse = !(bool)Get(cw, "cleaned");
        directPrimaryTargetLeavingFalse = !(bool)Get(cw, "Leaving");
        directPrimaryTargetContentPresent = ((Window)Get(cw, "Window")).Content != null;
        directPrimaryTargetTimerEnabled = ((DispatcherTimer)Get(cw, "timer")).IsEnabled;
    }

    static void ResetFocusObservation(object target = null)
    {
        focusCalls = 0;
        lastFocusOwners = -1;
        focusTarget = target;
        directPrimaryTargetRegistered = false;
        directPrimaryTargetOrdered = false;
        directPrimaryTargetCleanedFalse = false;
        directPrimaryTargetLeavingFalse = false;
        directPrimaryTargetContentPresent = false;
        directPrimaryTargetTimerEnabled = false;
    }

    static void FocusCandidates()
    {
        // Pure R1 candidate policy: no real DSH window, enumeration or
        // foreground API is touched. The production callback feeds these same
        // checks from EnumWindows and selects only a single surviving window.
        Type nativeType = helper.GetType("DshNotifyCards.Native", true);
        MethodInfo filter = nativeType.GetMethod("IsFocusCandidate", BindingFlags.Static | BindingFlags.NonPublic);
        Check("Focus candidate policy exists", filter != null);
        if (filter != null)
        {
            Check("visible unowned titled non-tool window is a candidate", (bool)filter.Invoke(null, new object[] { true, false, "DeepSeek Harness", false }));
            Check("hidden window is not a candidate", !(bool)filter.Invoke(null, new object[] { false, false, "DeepSeek Harness", false }));
            Check("owned window is not a candidate", !(bool)filter.Invoke(null, new object[] { true, true, "DeepSeek Harness", false }));
            Check("empty-title window is not a candidate", !(bool)filter.Invoke(null, new object[] { true, false, "", false }));
            Check("whitespace-title window is not a candidate", !(bool)filter.Invoke(null, new object[] { true, false, " \t ", false }));
            Check("null-title window is not a candidate", !(bool)filter.Invoke(null, new object[] { true, false, null, false }));
            Check("tool window is not a candidate", !(bool)filter.Invoke(null, new object[] { true, false, "DeepSeek Harness", true }));
        }

        MethodInfo select = nativeType.GetMethod("SelectSoleCandidate", BindingFlags.Static | BindingFlags.NonPublic);
        Check("Focus sole-candidate policy exists", select != null);
        if (select != null)
        {
            Check("null candidate list selects no window", (IntPtr)select.Invoke(null, new object[] { null }) == IntPtr.Zero);
            List<IntPtr> candidates = new List<IntPtr>();
            Check("zero candidates select no window", (IntPtr)select.Invoke(null, new object[] { candidates }) == IntPtr.Zero);
            candidates.Add(new IntPtr(0x101));
            Check("one candidate is selected exactly", (IntPtr)select.Invoke(null, new object[] { candidates }) == new IntPtr(0x101));
            candidates.Add(new IntPtr(0x202));
            Check("multiple candidates never guess a window", (IntPtr)select.Invoke(null, new object[] { candidates }) == IntPtr.Zero);
        }

        MethodInfo hiddenPolicy = nativeType.GetMethod("IsHiddenRestoreCandidate", BindingFlags.Static | BindingFlags.NonPublic);
        Check("Hidden restore policy exists", hiddenPolicy != null);
        if (hiddenPolicy != null)
        {
            Check("hidden unowned titled Chrome_WidgetWin_1 is restorable", (bool)hiddenPolicy.Invoke(null, new object[] { false, false, "DeepSeek Harness", false, "Chrome_WidgetWin_1" }));
            Check("visible main window is not a hidden restore candidate", !(bool)hiddenPolicy.Invoke(null, new object[] { true, false, "DeepSeek Harness", false, "Chrome_WidgetWin_1" }));
            Check("hidden non-DSH class is not restorable", !(bool)hiddenPolicy.Invoke(null, new object[] { false, false, "DeepSeek Harness", false, "Chrome_WidgetWin_0" }));
            Check("hidden empty class is not restorable", !(bool)hiddenPolicy.Invoke(null, new object[] { false, false, "DeepSeek Harness", false, "" }));
            Check("hidden empty title is not restorable", !(bool)hiddenPolicy.Invoke(null, new object[] { false, false, "", false, "Chrome_WidgetWin_1" }));
            Check("hidden owned window is not restorable", !(bool)hiddenPolicy.Invoke(null, new object[] { false, true, "DeepSeek Harness", false, "Chrome_WidgetWin_1" }));
            Check("hidden tool window is not restorable", !(bool)hiddenPolicy.Invoke(null, new object[] { false, false, "DeepSeek Harness", true, "Chrome_WidgetWin_1" }));
        }

        MethodInfo selectWindow = nativeType.GetMethod("SelectFocusWindow", BindingFlags.Static | BindingFlags.NonPublic);
        Check("Focus window selection policy exists", selectWindow != null);
        if (selectWindow != null)
        {
            List<IntPtr> visibleOne = new List<IntPtr> { new IntPtr(0x301) };
            List<IntPtr> visibleTwo = new List<IntPtr> { new IntPtr(0x301), new IntPtr(0x302) };
            List<IntPtr> hiddenOne = new List<IntPtr> { new IntPtr(0x401) };
            List<IntPtr> hiddenTwo = new List<IntPtr> { new IntPtr(0x401), new IntPtr(0x402) };
            Check("one visible window wins over hidden fallback", (IntPtr)selectWindow.Invoke(null, new object[] { visibleOne, hiddenOne }) == new IntPtr(0x301));
            Check("multiple visible windows never guess via hidden fallback", (IntPtr)selectWindow.Invoke(null, new object[] { visibleTwo, hiddenOne }) == IntPtr.Zero);
            Check("no visible window chooses one hidden main window", (IntPtr)selectWindow.Invoke(null, new object[] { new List<IntPtr>(), hiddenOne }) == new IntPtr(0x401));
            Check("multiple hidden windows never guess", (IntPtr)selectWindow.Invoke(null, new object[] { null, hiddenTwo }) == IntPtr.Zero);
            Check("null candidate lists choose no window", (IntPtr)selectWindow.Invoke(null, new object[] { null, null }) == IntPtr.Zero);
        }
    }

    static void Geometry()
    {
        MethodInfo layout = controllerType.GetMethod("ComputeLayout", AnyInstance);
        if (layout == null) { Check("ComputeLayout exists", false); return; }
        // Expanded: single on the primary desktop keeps the exact legacy spot.
        double[] one = Layout(layout, new Rect(0, 0, 1920, 1032), new bool[] { false });
        Check("1920x1032 1 expanded newest position unchanged", Near(one[0], 800));
        Check("1920x1032 1 expanded window inside work area", Within(one, new bool[] { false }, new Rect(0, 0, 1920, 1032)));
        // Four on the primary desktop keep the legacy ladder exactly.
        Rect normal = new Rect(0, 0, 1920, 1032);
        double[] four = Layout(layout, normal, new bool[] { false, false, false, false });
        Check("1920x1032 4 expanded oldest..newest positions unchanged", Near(four[0], 128) && Near(four[1], 352) && Near(four[2], 576) && Near(four[3], 800));
        Check("1920x1032 4 expanded windows inside work area", Within(four, new bool[] { false, false, false, false }, normal));
        // Five expanded cards overflow at 1080p: the newest stays pinned at the
        // bottom, older windows are compressed upward inside the work area.
        Rect small = new Rect(0, 0, 1366, 768);
        double[] fourSmall = Layout(layout, small, new bool[] { false, false, false, false });
        Check("1366x768 4 expanded newest top pinned", Near(fourSmall[3], 536));
        Check("1366x768 4 expanded newest bottom inside", fourSmall[3] + 224 <= 768 + 0.01);
        Check("1366x768 4 expanded windows inside work area", Within(fourSmall, new bool[] { false, false, false, false }, small));
        Check("1366x768 4 expanded order monotonic", Increasing(fourSmall));
        double[] five = Layout(layout, normal, new bool[] { false, false, false, false, false });
        Check("1920x1032 5 expanded newest top/bottom unchanged", Near(five[4], 800) && five[4] + 224 <= 1032 + 0.01);
        Check("1920x1032 5 expanded windows inside work area", Within(five, new bool[] { false, false, false, false, false }, normal));
        Check("1920x1032 5 expanded oldest compressed to top margin", Near(five[0], 8));
        Check("1920x1032 5 expanded order monotonic", Increasing(five));
        // Seventeen collapsed bars: newest bar stays fully inside, all older
        // bars use their real collapsed height (62 including padding).
        bool[] seventeenFlags = new bool[17];
        for (int i = 0; i < seventeenFlags.Length; i++) seventeenFlags[i] = true;
        double[] seventeen = Layout(layout, normal, seventeenFlags);
        Check("1920x1032 17 collapsed newest top/bottom unchanged", Near(seventeen[16], 962) && seventeen[16] + 62 <= 1032 + 0.01);
        Check("1920x1032 17 collapsed windows inside work area", Within(seventeen, seventeenFlags, normal));
        Check("1920x1032 17 collapsed oldest compressed to top margin", Near(seventeen[0], 8));
        Check("1920x1032 17 collapsed order monotonic", Increasing(seventeen));
    }

    static double[] Layout(MethodInfo layout, Rect wa, bool[] collapsed)
    {
        Array stack = Array.CreateInstance(cardType, collapsed.Length);
        List<object> made = new List<object>();
        try
        {
            for (int i = 0; i < collapsed.Length; i++)
            {
                object cw = NewCard("geom-" + i, "done", "geom-owner", "几何探针 " + i);
                Set(cw, "Collapsed", collapsed[i]);
                Window w = (Window)Get(cw, "Window");
                w.Height = collapsed[i] ? 62 : 224;
                stack.SetValue(cw, i);
                made.Add(cw);
            }
            return (double[])layout.Invoke(controller, new object[] { wa, stack });
        }
        finally
        {
            foreach (object cw in made)
            {
                try { ((Window)Get(cw, "Window")).Close(); } catch { }
            }
        }
    }

    static bool Near(double a, double b) { return Math.Abs(a - b) < 0.02; }
    static bool Increasing(double[] tops)
    {
        for (int i = 1; i < tops.Length; i++) if (!(tops[i] > tops[i - 1])) return false;
        return true;
    }
    static bool Within(double[] tops, bool[] collapsed, Rect wa)
    {
        double left = wa.Right - 16 - 360 - 8;
        for (int i = 0; i < tops.Length; i++)
        {
            double height = collapsed[i] ? 62 : 224;
            if (tops[i] < wa.Top + 8 - 0.02) return false;
            if (tops[i] + height > wa.Bottom + 0.02) return false;
            if (left < wa.Left - 0.02 || left + 376 > wa.Right + 0.02) return false;
        }
        return true;
    }

    static object Add(string id, string owner, bool demo = false)
    {
        object cw = NewCard(id, "done", owner, "资源释放探针", demo);
        cards.Add(id, cw);
        order.Add(id);
        return cw;
    }

    static void AssertCleaned(string name, object cw)
    {
        DispatcherTimer timer = (DispatcherTimer)Get(cw, "timer");
        Check(name + " timer stopped", !timer.IsEnabled);
        Check(name + " tick handler detached", Get(cw, "tickHandler") == null);
        Check(name + " loaded/closed handlers detached", Get(cw, "loadedHandler") == null && Get(cw, "closedHandler") == null);
        HashSet<FrameworkElement> interactive = (HashSet<FrameworkElement>)Get(cw, "interactive");
        Check(name + " interactive elements released", interactive.Count == 0);
        Window w = (Window)Get(cw, "Window");
        Border card = (Border)Get(cw, "card");
        Check(name + " visual window content released", w.Content == null);
        Check(name + " visual card child released", card.Child == null);
        Check(name + " cleanup flags", (bool)Get(cw, "cleaned") && (bool)Get(cw, "Leaving"));
    }

    static void ExpectTimer(string name, object cw)
    {
        DispatcherTimer timer = (DispatcherTimer)Get(cw, "timer");
        Check(name + " timer initially running", timer.IsEnabled);
    }

    static void Invoke(string method, params object[] args)
    {
        controllerType.GetMethod(method, AnyInstance).Invoke(controller, args);
    }

    static void LifecyclePrimary()
    {
        // Directly invoke Primary for a non-demo card while another owner's card
        // remains. This bypasses OnCardClicked (no click, and no Leaving=true or
        // timer stop from that entry point) and never touches a real DSH window;
        // the test-only FocusHook records the two-owner gate without focusing it.
        object other = Add("res-other-owner", "probe-other");
        object cw = Add("res-primary", "probe-click");
        ExpectTimer("Primary", cw);
        ResetFocusObservation(cw);
        Invoke("Primary", cw);
        Check("Primary removes native id", !cards.Contains("res-primary") && !order.Contains("res-primary"));
        AssertCleaned("Primary", cw);
        Check("Primary non-demo multiple owners reaches focus gate once", focusCalls == 1);
        Check("Primary passes the distinct owner count", lastFocusOwners == 2);
        Check("Primary direct-call focus observes target still registered", directPrimaryTargetRegistered);
        Check("Primary direct-call focus observes target still in layout order", directPrimaryTargetOrdered);
        Check("Primary direct-call focus observes target cleaned=false and Leaving=false", directPrimaryTargetCleanedFalse && directPrimaryTargetLeavingFalse);
        Check("Primary direct-call focus observes target window content still present", directPrimaryTargetContentPresent);
        Check("Primary direct-call focus observes target timer enabled", directPrimaryTargetTimerEnabled);
        DispatcherTimer otherTimer = (DispatcherTimer)Get(other, "timer");
        Check("Primary leaves other owner's timer alive", otherTimer.IsEnabled);
        Invoke("RemoveFromUser", other);
        AssertCleaned("Primary cleanup dummy", other);
    }

    static void LifecycleFocusPolicy()
    {
        // Directly invoke Primary for a demo, a renderer-only sample: Primary
        // must emit/remove but never reach the helper's focus gate, even with a
        // single owner.
        object demo = Add("res-demo-focus", "probe-demo", true);
        ExpectTimer("demo focus", demo);
        ResetFocusObservation(demo);
        Invoke("Primary", demo);
        Check("demo Primary emits and removes its native id", !cards.Contains("res-demo-focus") && !order.Contains("res-demo-focus"));
        AssertCleaned("demo focus", demo);
        Check("demo Primary never invokes the native focus gate", focusCalls == 0);
        Check("demo Primary leaves no owner count request", lastFocusOwners == -1);

        // Directly invoke Primary for one non-demo reminder with one live owner:
        // this reaches the helper's single-owner branch and test-only focus gate.
        object single = Add("res-single-focus", "probe-single");
        ExpectTimer("direct-call single-owner Primary", single);
        ResetFocusObservation(single);
        Invoke("Primary", single);
        Check("single-owner direct-call Primary removes its native id", !cards.Contains("res-single-focus") && !order.Contains("res-single-focus"));
        AssertCleaned("direct-call single-owner Primary", single);
        Check("single-owner direct-call Primary reaches focus gate once", focusCalls == 1);
        Check("single-owner direct-call Primary passes one owner", lastFocusOwners == 1);
        Check("single-owner direct-call focus observes target still registered", directPrimaryTargetRegistered);
        Check("single-owner direct-call focus observes target still in layout order", directPrimaryTargetOrdered);
        Check("single-owner direct-call focus observes target cleaned=false and Leaving=false", directPrimaryTargetCleanedFalse && directPrimaryTargetLeavingFalse);
        Check("single-owner direct-call focus observes target window content still present", directPrimaryTargetContentPresent);
        Check("single-owner direct-call focus observes target timer enabled", directPrimaryTargetTimerEnabled);
    }

    static void LifecycleUserClose()
    {
        object cw = Add("res-user-close", "probe-close");
        ExpectTimer("user close", cw);
        Invoke("RemoveFromUser", cw);
        Check("user close removes native id", !cards.Contains("res-user-close") && !order.Contains("res-user-close"));
        AssertCleaned("user close", cw);
    }

    static void LifecycleHostRemove()
    {
        object cw = Add("res-host-remove", "probe-remove");
        ExpectTimer("host remove", cw);
        Dictionary<string, object> msg = new Dictionary<string, object>();
        msg["cmd"] = "remove"; msg["id"] = "res-host-remove"; msg["owner"] = "probe-remove";
        Invoke("Dispatch", "remove", msg);
        Check("host remove drops native id", !cards.Contains("res-host-remove") && !order.Contains("res-host-remove"));
        AssertCleaned("host remove", cw);
    }

    static void LifecycleReset()
    {
        object a = Add("res-reset-a", "probe-reset");
        object b = Add("res-reset-b", "probe-reset");
        ExpectTimer("reset first", a);
        ExpectTimer("reset second", b);
        Dictionary<string, object> msg = new Dictionary<string, object>();
        msg["cmd"] = "reset"; msg["owner"] = "probe-reset";
        Invoke("Dispatch", "reset", msg);
        Check("reset empties controller maps", cards.Count == 0 && order.Count == 0);
        AssertCleaned("reset first", a);
        AssertCleaned("reset second", b);
    }

    static void LifecycleWindowClosed()
    {
        object cw = Add("res-os-closed", "probe-os-close");
        ExpectTimer("OS closed", cw);
        // A real OS close calls this handler; exercise the same public path.
        cw.GetType().GetField("Leaving", AnyInstance).SetValue(cw, true);
        Invoke("OnWindowClosed", cw);
        Check("OS closed drops native id", !cards.Contains("res-os-closed") && !order.Contains("res-os-closed"));
        AssertCleaned("OS closed", cw);
    }

    static void LifecycleOwnerIsolation()
    {
        object a = Add("iso-a", "owner-a");
        object b = Add("iso-b", "owner-b");
        ExpectTimer("owner isolation A", a);
        ExpectTimer("owner isolation B", b);

        Dictionary<string, object> msg = new Dictionary<string, object>();
        msg["cmd"] = "remove"; msg["id"] = "iso-a"; msg["owner"] = "owner-b";
        Invoke("Dispatch", "remove", msg);
        Check("foreign remove keeps other owner card", cards.Contains("iso-a") && ((DispatcherTimer)Get(a, "timer")).IsEnabled);

        msg = new Dictionary<string, object>();
        msg["cmd"] = "remove"; msg["id"] = "iso-a"; msg["owner"] = "";
        Invoke("Dispatch", "remove", msg);
        Check("ownerless remove cannot delete an owned card", cards.Contains("iso-a"));

        msg = new Dictionary<string, object>();
        msg["cmd"] = "reset"; msg["owner"] = "owner-b";
        Invoke("Dispatch", "reset", msg);
        Check("owner reset removes only its card", !cards.Contains("iso-b") && !order.Contains("iso-b") && cards.Contains("iso-a"));
        Check("owner reset leaves other owner's timer alive", ((DispatcherTimer)Get(a, "timer")).IsEnabled);
        AssertCleaned("owner reset B", b);

        object b2 = Add("iso-b2", "owner-b");
        msg = new Dictionary<string, object>();
        msg["cmd"] = "collapseAll"; msg["owner"] = "owner-b";
        Invoke("Dispatch", "collapseAll", msg);
        Check("owner collapse folds only its card", ((bool)Get(b2, "Collapsed")) && !((bool)Get(a, "Collapsed")));

        msg = new Dictionary<string, object>();
        msg["cmd"] = "remove"; msg["id"] = "iso-a"; msg["owner"] = "owner-a";
        Invoke("Dispatch", "remove", msg);
        Check("owner remove deletes its own card", !cards.Contains("iso-a") && !order.Contains("iso-a"));
        AssertCleaned("owner remove A", a);
        msg = new Dictionary<string, object>();
        msg["cmd"] = "remove"; msg["id"] = "iso-b2"; msg["owner"] = "owner-b";
        Invoke("Dispatch", "remove", msg);
        AssertCleaned("owner isolation cleanup", b2);
    }

    static void LifecycleQuit()
    {
        object cw = Add("res-quit", "probe-quit");
        ExpectTimer("quit", cw);
        Dictionary<string, object> msg = new Dictionary<string, object>();
        msg["cmd"] = "quit";
        try
        {
            Invoke("Dispatch", "quit", msg);
            Check("quit empties controller maps", cards.Count == 0 && order.Count == 0);
            AssertCleaned("quit", cw);
        }
        catch (Exception ex)
        {
            Exception inner = ex is TargetInvocationException && ex.InnerException != null ? ex.InnerException : ex;
            Check("quit dispatch completed: " + inner.Message, false);
        }
    }
}
