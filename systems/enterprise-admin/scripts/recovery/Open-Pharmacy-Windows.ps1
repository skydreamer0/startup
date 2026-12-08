# Windows entry for a separately provisioned and verified loopback installation.
# This does not provision, configure, or expose a server.
Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing
$form = New-Object System.Windows.Forms.Form
$form.Text = 'Pharmacy RC.1 - Local trial'
$form.Size = New-Object System.Drawing.Size(480, 220)
$form.StartPosition = 'CenterScreen'
$label = New-Object System.Windows.Forms.Label
$label.Location = New-Object System.Drawing.Point(20, 15)
$label.Size = New-Object System.Drawing.Size(430, 65)
$label.Text = 'Opens an already provisioned local installation only. Verify that this computer has the intended RC.1 service at 127.0.0.1:18770 before signing in.'
$form.Controls.Add($label)
$admin = New-Object System.Windows.Forms.Button
$admin.Location = New-Object System.Drawing.Point(20, 90)
$admin.Size = New-Object System.Drawing.Size(190, 40)
$admin.Text = 'Open Admin'
$admin.Add_Click({ Start-Process 'http://127.0.0.1:18770/' })
$form.Controls.Add($admin)
$pos = New-Object System.Windows.Forms.Button
$pos.Location = New-Object System.Drawing.Point(230, 90)
$pos.Size = New-Object System.Drawing.Size(190, 40)
$pos.Text = 'Open POS'
$pos.Add_Click({ Start-Process 'http://127.0.0.1:18770/pos/' })
$form.Controls.Add($pos)
[void]$form.ShowDialog()
